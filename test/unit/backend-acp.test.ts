import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUTH_REQUIRED_MESSAGE,
  AcpBackend,
  JsonRpcPeer,
  RpcError,
  planModel,
} from '../../src/backend/index.js';
import { RelayError } from '../../src/types/index.js';
import type { AgyEvent, AgyRunSpec } from '../../src/types/index.js';
import { createFakeAgy, isProcessAlive, waitForProcessExit } from '../kit/fake-agy.js';
import type { FakeAcpScenario, FakeAgy, FakeAgyRecord } from '../kit/fake-agy.js';
import { removeTempDir } from '../kit/temp-dir.js';

const FIXTURE = path.resolve(__dirname, '../fixtures/agy/1.5.32/acp-hello.log.json');

let fake: FakeAgy | undefined;
let backend: AcpBackend | undefined;
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-ws-'));
});
afterEach(async () => {
  await backend?.close();
  backend = undefined;
  await fake?.cleanup();
  fake = undefined;
  await removeTempDir(cwd);
});

function setup(acp: FakeAcpScenario = {}, extra: Partial<ConstructorParameters<typeof AcpBackend>[0]> = {}) {
  fake = createFakeAgy({ acp });
  backend = new AcpBackend({ ...fake.backendOptions(), killGraceMs: 500, cancelGraceMs: 1_000, ...extra });
  return backend;
}

function spec(over: Partial<AgyRunSpec> = {}): AgyRunSpec {
  return {
    prompt: 'hello',
    cwd,
    mode: 'plan',
    sandbox: true,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
    ...over,
  };
}

async function runCollect(b: AcpBackend, s: AgyRunSpec) {
  const events: AgyEvent[] = [];
  const result = await b.run(s, (e) => events.push(e));
  return { result, events };
}

const acpRecords = (): FakeAgyRecord[] => fake!.records().filter((r) => r.subcommand === 'acp');
const received = (method: string) =>
  acpRecords()
    .flatMap((r) => r.acp?.received ?? [])
    .filter((m) => m.method === method);

describe('AcpBackend.run', () => {
  it('starts `agy acp`, opens a session in the isolated dir, sets plan mode and returns the answer', async () => {
    const b = setup();
    const { result, events } = await runCollect(b, spec({ prompt: 'Say "hi" 你好' }));

    expect(result).toMatchObject({
      conversationId: 'fake-session-1',
      status: 'SUCCESS',
      response: 'Say "hi" 你好',
      exitCode: 0,
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        thinking_tokens: 1,
        cache_read_tokens: 0,
        total_tokens: 12,
      },
    });
    const [rec] = acpRecords();
    expect(rec!.argv).toEqual(['acp']);
    const [init] = received('initialize');
    expect(init!.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const session = rec!.acp!.sessions[0]!;
    expect(path.resolve(session.cwd)).toBe(path.resolve(cwd));
    expect(session.mcpServers).toEqual([]);
    expect(session.calls[0]).toEqual({
      method: 'session/set_mode',
      params: { sessionId: 'fake-session-1', modeId: 'plan' },
    });
    expect(received('session/prompt')[0]!.params).toEqual({
      sessionId: 'fake-session-1',
      prompt: [{ type: 'text', text: 'Say "hi" 你好' }],
    });

    expect(events[0]).toMatchObject({
      type: 'init',
      conversationId: 'fake-session-1',
      permissionMode: 'acp:plan',
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'step', stepType: 'agent_response', textDelta: 'Say "hi" 你好' }),
    );
    expect(events.at(-1)).toEqual({ type: 'result', result });
  });

  it('reuses one agy process for later runs and closes each session', async () => {
    const b = setup();
    await runCollect(b, spec({ prompt: 'one' }));
    const pid = b.pid;
    const { result } = await runCollect(b, spec({ prompt: 'two' }));
    expect(result.response).toBe('two');
    expect(b.pid).toBe(pid);
    expect(acpRecords()).toHaveLength(1);
    const sessions = acpRecords()[0]!.acp!.sessions;
    expect(sessions.map((s) => s.sessionId)).toEqual(['fake-session-1', 'fake-session-2']);
    await expect.poll(() => received('session/close').length).toBe(2);
  });

  it('runs sessions concurrently on one process', async () => {
    const b = setup({
      turns: [
        {
          steps: [
            { sleepMs: 200 },
            {
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{{prompt}}' } },
            },
            { result: { stopReason: 'end_turn' } },
          ],
        },
      ],
    });
    const [a, c] = await Promise.all([
      runCollect(b, spec({ prompt: 'A' })),
      runCollect(b, spec({ prompt: 'C' })),
    ]);
    expect([a.result.response, c.result.response]).toEqual(['A', 'C']);
    expect(acpRecords()).toHaveLength(1);
  });

  it('keeps a prompt that starts with "/" from being read as a slash command', async () => {
    const b = setup();
    const { result } = await runCollect(b, spec({ prompt: '/usage' }));
    expect(result.response).toBe('Prompt:\n/usage');
  });

  it('leaves the mode alone for mode "default"', async () => {
    const b = setup();
    const { events } = await runCollect(b, spec({ mode: 'default' }));
    expect(acpRecords()[0]!.acp!.sessions[0]!.calls.filter((c) => c.method === 'session/set_mode')).toEqual(
      [],
    );
    expect(events[0]).toMatchObject({ permissionMode: 'acp:default' });
  });

  it('selects model and thinking level through the session config options', async () => {
    const b = setup();
    const { events } = await runCollect(b, spec({ model: 'fake-model-medium' }));
    const calls = acpRecords()[0]!.acp!.sessions[0]!.calls.filter((c) => c.method !== 'session/set_mode');
    expect(calls).toEqual([
      {
        method: 'session/set_config_option',
        params: { sessionId: 'fake-session-1', configId: 'thought_level', value: 'medium' },
      },
    ]);
    expect(events[0]).toMatchObject({ type: 'init', model: 'fake-model-medium' });

    await runCollect(b, spec({ effort: 'max' }));
    const second = acpRecords()[0]!.acp!.sessions[1]!.calls;
    expect(second.find((c) => c.method === 'session/set_config_option')).toEqual({
      method: 'session/set_config_option',
      params: { sessionId: 'fake-session-2', configId: 'thought_level', value: 'xhigh' },
    });
  });

  it('falls back to session/set_model when agy refuses the config option', async () => {
    const b = setup({
      methods: { 'session/set_config_option': { error: { code: -32601, message: 'nope' } } },
    });
    const { result } = await runCollect(b, spec({ model: 'fake-model-low' }));
    expect(result.status).toBe('SUCCESS');
    expect(acpRecords()[0]!.acp!.sessions[0]!.calls.find((c) => c.method === 'session/set_model')).toEqual({
      method: 'session/set_model',
      params: { sessionId: 'fake-session-1', modelId: 'fake-model-low' },
    });
  });

  it('ends with an "unknown model" error for a model agy does not offer, without prompting', async () => {
    const b = setup();
    const { result } = await runCollect(b, spec({ model: 'gpt-5.5' }));
    expect(result).toMatchObject({ status: 'ERROR' });
    expect(result.synthetic).toBeUndefined();
    expect(result.error).toMatch(/unknown model "gpt-5\.5".*fake-model-low/);
    expect(received('session/prompt')).toEqual([]);
  });

  it('maps tool calls to tool steps and returns the last agent message', async () => {
    const b = setup({
      turns: [
        {
          steps: [
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Let me look.' },
                messageId: 'm1',
              },
            },
            {
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 't1',
                title: 'Read img/a.png',
                kind: 'read',
                status: 'pending',
                locations: [{ path: '{{cwd}}/img/a.png' }],
              },
            },
            { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '{"message":' },
                messageId: 'm2',
              },
            },
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '"ok"}' },
                messageId: 'm2',
              },
            },
            {
              update: {
                sessionUpdate: 'usage_update',
                used: 5,
                size: 100,
                _meta: { antigravity: { turnUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } },
              },
            },
            { result: { stopReason: 'end_turn' } },
          ],
        },
      ],
    });
    const { result, events } = await runCollect(b, spec());
    expect(result.response).toBe('{"message":"ok"}');
    expect(result.usage).toEqual({ input_tokens: 7, output_tokens: 3, total_tokens: 10 });
    const tools = events.filter((e) => e.type === 'step' && e.stepType === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ state: 'ACTIVE', toolName: 'read_file' });
    expect(tools[1]).toMatchObject({
      state: 'DONE',
      toolName: 'read_file',
      stepIndex: (tools[0] as { stepIndex: number }).stepIndex,
    });
    expect((tools[0] as { toolInfo: { parameters: unknown } }).toolInfo.parameters).toEqual({
      locations: [{ path: `${cwd}/img/a.png` }],
    });
  });

  it('rejects permission requests, except reads inside the session dir, and reports denied actions', async () => {
    const options = [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'always', name: 'Always', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ];
    const b = setup({
      turns: [
        {
          steps: [
            {
              requestPermission: {
                toolCall: {
                  toolCallId: 'r1',
                  title: 'Read a.png',
                  kind: 'read',
                  locations: [{ path: '{{cwd}}/img/a.png' }],
                },
                options,
              },
            },
            {
              requestPermission: {
                toolCall: {
                  toolCallId: 'r2',
                  title: 'Read secrets',
                  kind: 'read',
                  locations: [{ path: '{{cwd}}/../x.txt' }],
                },
                options,
              },
            },
            {
              requestPermission: {
                toolCall: {
                  toolCallId: 'e1',
                  title: 'Run npm test',
                  kind: 'execute',
                  rawInput: { command: 'npm test' },
                },
                options,
              },
            },
            { result: { stopReason: 'end_turn' } },
          ],
        },
      ],
    });
    const { result, events } = await runCollect(b, spec());
    const answers = acpRecords()[0]!.acp!.sessions[0]!.permissionAnswers;
    expect(answers).toEqual([
      { outcome: { outcome: 'selected', optionId: 'yes' } },
      { outcome: { outcome: 'selected', optionId: 'no' } },
      { outcome: { outcome: 'selected', optionId: 'no' } },
    ]);
    expect(result.deniedActions).toEqual([
      { action: 'read_file', display_name: 'Read secrets' },
      { action: 'acp_execute', display_name: 'Run npm test' },
    ]);
    const deniedStep = events.find((e) => e.type === 'step' && e.toolName === 'acp_execute');
    expect(deniedStep).toMatchObject({
      state: 'ERROR',
      toolInfo: { parameters: { command: 'npm test' }, error: { message: 'the relay denied permission' } },
    });
  });

  it('answers "cancelled" when a permission request offers no reject option', async () => {
    const b = setup({
      turns: [
        {
          steps: [
            {
              requestPermission: {
                toolCall: { toolCallId: 'e1', title: 'Edit', kind: 'edit' },
                options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
              },
            },
            { result: { stopReason: 'end_turn' } },
          ],
        },
      ],
    });
    await runCollect(b, spec());
    expect(acpRecords()[0]!.acp!.sessions[0]!.permissionAnswers).toEqual([
      { outcome: { outcome: 'cancelled' } },
    ]);
  });

  it('cancels the session on abort and keeps the process for the next run', async () => {
    const b = setup({
      turns: [{ steps: [{ sleepMs: 10_000 }, { result: { stopReason: 'end_turn' } }] }, DEFAULT_TURN],
    });
    const ac = new AbortController();
    const run = b.run(spec({ signal: ac.signal }), () => {});
    await expect.poll(() => received('session/prompt').length).toBe(1);
    const reason = new Error('client went away');
    ac.abort(reason);
    await expect(run).rejects.toBe(reason);
    expect(received('session/cancel')[0]!.params).toEqual({ sessionId: 'fake-session-1' });
    const pid = b.pid!;
    expect(isProcessAlive(pid)).toBe(true);
    const { result } = await runCollect(b, spec({ prompt: 'again' }));
    expect(result.response).toBe('again');
    expect(b.pid).toBe(pid);
  });

  it('kills the process when a timed-out turn ignores session/cancel', async () => {
    const b = setup({ turns: [{ ignoreCancel: true, steps: [{ hang: true }] }] }, { cancelGraceMs: 200 });
    const run = b.run(spec({ timeoutMs: 500 }), () => {});
    await expect(run).rejects.toMatchObject({ code: 'agy_timeout' });
    const [rec] = acpRecords();
    expect(await waitForProcessExit(rec!.pid)).toBe(true);
    expect(b.pid).toBeUndefined();
  });

  it('returns a synthetic ERROR result when agy exits mid-turn, then starts a new process', async () => {
    const b = setup({
      turns: [
        {
          steps: [
            { stderr: 'AGY_ERROR: {"short_error":"backend unavailable","retryable":true}' },
            { sleepMs: 50 },
            { exit: 3 },
          ],
        },
        DEFAULT_TURN,
      ],
    });
    const { result, events } = await runCollect(b, spec());
    expect(result).toMatchObject({ status: 'ERROR', synthetic: true, exitCode: 3 });
    expect(result.stderrTail).toContain('AGY_ERROR');
    expect(events).toContainEqual({ type: 'stderr', line: expect.stringContaining('AGY_ERROR') as string });
    const again = await runCollect(b, spec({ prompt: 'next' }));
    expect(again.result.response).toBe('next');
    expect(acpRecords()).toHaveLength(2);
  });

  it('stops at once when agy asks for a browser login', async () => {
    const b = setup({
      startStderr: ['Authentication required. Opening https://accounts.google.com/o/oauth2/auth?x=1'],
      hangOnStart: true,
    });
    const t0 = Date.now();
    const { result } = await runCollect(b, spec());
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(result).toMatchObject({ status: 'ERROR', error: AUTH_REQUIRED_MESSAGE, synthetic: true });
  });

  it('maps an ACP auth_required error to the auth message', async () => {
    const b = setup({
      methods: { 'session/new': { error: { code: -32000, message: 'Authentication required' } } },
    });
    const { result } = await runCollect(b, spec());
    expect(result).toMatchObject({ status: 'ERROR', error: AUTH_REQUIRED_MESSAGE });
  });

  it('maps a non-end_turn stop reason to ERROR', async () => {
    const b = setup({ turns: [{ steps: [{ result: { stopReason: 'max_tokens' } }] }] });
    const { result } = await runCollect(b, spec());
    expect(result).toMatchObject({ status: 'ERROR', error: 'agy stopped the turn: max_tokens' });
  });

  it('refuses an agent with another protocol version', async () => {
    const b = setup({ methods: { initialize: { result: { protocolVersion: 2 } } } });
    await expect(b.run(spec(), () => {})).rejects.toMatchObject({ code: 'agy_failed' });
  });

  it('rejects with the callback error and cancels the turn', async () => {
    const b = setup();
    const boom = new Error('boom');
    await expect(
      b.run(spec(), (e) => {
        if (e.type === 'step') throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it('passes the argv through checkArgs before spawning', async () => {
    const seen: (readonly string[])[] = [];
    const b = setup({}, { checkArgs: (a) => seen.push(a) });
    await runCollect(b, spec());
    expect(seen).toContainEqual(['acp']);
  });

  it('closes an idle process after idleCloseMs', async () => {
    const b = setup({}, { idleCloseMs: 100 });
    await runCollect(b, spec());
    const [rec] = acpRecords();
    expect(await waitForProcessExit(rec!.pid)).toBe(true);
  });

  it('close() stops the process and later runs fail', async () => {
    const b = setup();
    await runCollect(b, spec());
    const pid = b.pid!;
    await b.close();
    expect(await waitForProcessExit(pid)).toBe(true);
    await expect(b.run(spec(), () => {})).rejects.toBeInstanceOf(RelayError);
  });

  it('answers listModels with `agy models`', async () => {
    const b = setup();
    expect(await b.listModels()).toEqual(['fake-model-pro', 'fake-model-flash']);
  });
});

const DEFAULT_TURN = {
  steps: [
    { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{{prompt}}' } } },
    { result: { stopReason: 'end_turn' } },
  ],
};

describe('planModel (real agy 1.5.32 session/new result)', () => {
  const log = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
    messages: { dir: string; msg: { id?: number; result?: Record<string, unknown> } }[];
  };
  const created = log.messages.find((m) => m.dir === 'in' && m.msg.id === 2)!.msg.result!;

  it('splits a full model id into family and thinking level', () => {
    expect(planModel(created, 'gemini-4-hydrogen-medium', undefined)).toMatchObject({
      family: 'gemini-4-hydrogen',
      thoughtLevel: 'medium',
      model: 'gemini-4-hydrogen-medium',
    });
  });

  it('sets the level again when the family changes, and lets effort override the id suffix', () => {
    expect(planModel(created, 'claude-opus-5-5-high', undefined)).toMatchObject({
      family: 'claude-opus-5-5',
      thoughtLevel: 'high',
      model: 'claude-opus-5-5-high',
    });
    expect(planModel(created, 'gemini-4-carbon-low', 'max')).toMatchObject({
      family: 'gemini-4-carbon',
      thoughtLevel: 'xhigh',
    });
  });

  it('changes nothing for the current model', () => {
    const plan = planModel(created, 'gemini-4-neon-high', undefined);
    expect(plan.family).toBeUndefined();
    expect(plan.thoughtLevel).toBeUndefined();
    expect(plan.model).toBe('gemini-4-neon-high');
  });

  it('accepts a family name and a model without a level suffix', () => {
    expect(planModel(created, 'gemini-pro-orchestrator', undefined)).toMatchObject({
      family: 'gemini-pro-orchestrator',
    });
  });

  it('reports an unknown model with what agy offers', () => {
    expect(planModel(created, 'gpt-5.5', undefined).error).toMatch(
      /unknown model "gpt-5\.5".*gemini-4-hydrogen-medium/,
    );
  });

  it('uses the effort alone when no model is given', () => {
    expect(planModel(created, undefined, 'low')).toMatchObject({
      thoughtLevel: 'low',
      model: 'gemini-4-neon-low',
    });
  });
});

describe('JsonRpcPeer', () => {
  function pair(onRequest: (m: string, p: unknown) => Promise<unknown> = () => Promise.resolve(null)) {
    const toPeer = new PassThrough();
    const fromPeer = new PassThrough();
    const notes: [string, unknown][] = [];
    const strays: unknown[] = [];
    const peer = new JsonRpcPeer(toPeer, fromPeer, {
      onRequest,
      onNotification: (m, p) => notes.push([m, p]),
      onStray: (r) => strays.push(r),
    });
    const sent: Record<string, unknown>[] = [];
    fromPeer.on('data', (c: Buffer) => {
      for (const l of c.toString('utf8').split('\n'))
        if (l.trim()) sent.push(JSON.parse(l) as Record<string, unknown>);
    });
    return { peer, toPeer, sent, notes, strays };
  }

  it('matches responses to requests, split across chunks', async () => {
    const { peer, toPeer, sent } = pair();
    const p = peer.request('a', { x: 1 });
    expect(sent[0]).toEqual({ jsonrpc: '2.0', id: 1, method: 'a', params: { x: 1 } });
    toPeer.write('{"jsonrpc":"2.0","id":1,');
    toPeer.write('"result":{"ok":true}}\n');
    await expect(p).resolves.toEqual({ ok: true });
  });

  it('turns error responses into RpcError', async () => {
    const { peer, toPeer } = pair();
    const p = peer.request('a', {});
    toPeer.write('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"auth"}}\n');
    await expect(p).rejects.toMatchObject({ code: -32000, message: 'auth' });
    await expect(p).rejects.toBeInstanceOf(RpcError);
  });

  it('answers incoming requests and reports handler errors with their code', async () => {
    const { toPeer, sent } = pair((m) =>
      m === 'ok' ? Promise.resolve({ fine: 1 }) : Promise.reject(new RpcError(-32601, 'no such method')),
    );
    toPeer.write('{"jsonrpc":"2.0","id":"a1","method":"ok","params":{}}\n');
    toPeer.write('{"jsonrpc":"2.0","id":"a2","method":"fs/read_text_file","params":{}}\n');
    await expect.poll(() => sent.length).toBe(2);
    expect(sent).toEqual([
      { jsonrpc: '2.0', id: 'a1', result: { fine: 1 } },
      { jsonrpc: '2.0', id: 'a2', error: { code: -32601, message: 'no such method' } },
    ]);
  });

  it('delivers notifications and reports stray lines', () => {
    const { toPeer, notes, strays } = pair();
    toPeer.write('{"jsonrpc":"2.0","method":"session/update","params":{"u":1}}\nnot json\n');
    expect(notes).toEqual([['session/update', { u: 1 }]]);
    expect(strays).toEqual(['not json']);
  });

  it('rejects pending and later requests once closed', async () => {
    const { peer } = pair();
    const p = peer.request('a', {});
    const gone = new Error('gone');
    peer.close(gone);
    await expect(p).rejects.toBe(gone);
    await expect(peer.request('b', {})).rejects.toBe(gone);
  });
});
