/**
 * Integration tests I1–I12 (docs/03 §4): real HTTP server + relay-core + OneShotBackend + fake-agy.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { waitForProcessExit } from '../kit/fake-agy.js';
import type { FakeAgyScenario } from '../kit/fake-agy.js';
import { codexBody, codexHeaders, startRelay } from '../kit/relay-harness.js';
import type { RelayHarness } from '../kit/relay-harness.js';
import type {
  OutputFunctionCallItem,
  OutputMessageItem,
  ResponsesStreamEvent,
} from '../../src/types/index.js';

let h: RelayHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const INIT = {
  event: {
    event: 'init',
    conversation_id: 'c1',
    init: { cwd: '{{cwd}}', tools: [], permission_mode: 'request-review' },
  },
};
const USAGE = { input_tokens: 100, output_tokens: 10, total_tokens: 110 };
function result(structured: unknown, extra: Record<string, unknown> = {}) {
  return {
    event: {
      event: 'result',
      result: {
        conversation_id: 'c1',
        status: 'SUCCESS',
        response: JSON.stringify(structured),
        structured_output: structured,
        usage: USAGE,
        ...extra,
      },
    },
  };
}
function toolStep(name: string, params: Record<string, unknown>) {
  return {
    event: {
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: name,
        tool_info: { name, parameters: params },
      },
    },
  };
}

const TEXT: FakeAgyScenario = { steps: [INIT, result({ message: 'hi', tool_calls: [] })] };

const types = (events: ResponsesStreamEvent[]) => events.map((e) => e.type);
const doneItems = (events: ResponsesStreamEvent[]) =>
  events.flatMap((e) => (e.type === 'response.output_item.done' ? [e.item] : []));
const last = (events: ResponsesStreamEvent[]) => events[events.length - 1]!;

describe('POST /v1/responses with fake-agy', () => {
  it('I1: plain text answer streams a complete message', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    const res = await h.post(codexBody(), { headers: codexHeaders() });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const t = types(res.events);
    expect(t[0]).toBe('response.created');
    expect(t).toContain('response.output_text.delta');
    expect(last(res.events).type).toBe('response.completed');
    const items = doneItems(res.events);
    expect(items).toHaveLength(1);
    const msg = items[0] as OutputMessageItem;
    expect(msg.type).toBe('message');
    expect(msg.content[0]!.text.length).toBeGreaterThan(0);
    const completed = last(res.events) as Extract<ResponsesStreamEvent, { type: 'response.completed' }>;
    expect(completed.response.usage?.total_tokens).toBeGreaterThan(0);
  });

  it('I2: one tool call becomes a function_call with valid JSON arguments', async () => {
    h = await startRelay({ scenario: 'single-tool-call' });
    const res = await h.post(codexBody());
    const items = doneItems(res.events);
    const calls = items.filter((i): i is OutputFunctionCallItem => i.type === 'function_call');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('exec_command');
    expect(JSON.parse(calls[0]!.arguments)).toEqual({ cmd: 'ls -la' });
    expect(calls[0]!.call_id).toMatch(/^call_/);
    expect(last(res.events).type).toBe('response.completed');
  });

  it('I3: two tool calls get increasing output_index and unique call ids', async () => {
    h = await startRelay({ scenario: 'multi-tool-call' });
    const res = await h.post(codexBody());
    const done = res.events.filter(
      (e): e is Extract<ResponsesStreamEvent, { type: 'response.output_item.done' }> =>
        e.type === 'response.output_item.done' && e.item.type === 'function_call',
    );
    expect(done).toHaveLength(2);
    expect(done[1]!.output_index).toBeGreaterThan(done[0]!.output_index);
    const ids = done.map((d) => (d.item as OutputFunctionCallItem).call_id);
    expect(new Set(ids).size).toBe(2);
  });

  it('follow-up turns with function_call_output render the tool result in the prompt', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    await h.post(codexBody('03-tool-turn-request-2-with-function_call_output.json'));
    const [rec] = h.runs();
    const prompt = (JSON.parse(rec!.stdinLines[0]!) as { message: { content: string } }).message.content;
    expect(prompt).toMatch(/<tool_call id="call_1" name="exec_command">/);
    expect(prompt).toMatch(/<tool_result id="call_1" name="exec_command">/);
    expect(prompt).toContain('hi-from-tool');
  });

  it('applies the tool allowlist once: prompt and schema only list allowed tools', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    await h.post(codexBody());
    const [rec] = h.runs();
    const prompt = (JSON.parse(rec!.stdinLines[0]!) as { message: { content: string } }).message.content;
    expect(prompt).toContain('<tool name="exec_command">');
    expect(prompt).toContain('<tool name="view_image">');
    expect(prompt).not.toContain('<tool name="list_agent_models">');
    expect(prompt).not.toMatch(/<tool name="multi_agent_v1\./);
    const logged = h.logs.find((l) => l.msg === 'request received')!;
    expect(logged.fields.droppedTools).toContain('list_agent_models');
  });

  it('I4: contract failure is retried with a repair note, then succeeds', async () => {
    h = await startRelay({ scenario: 'contract-retry' });
    const res = await h.post(codexBody());
    const recs = h.runs();
    expect(recs).toHaveLength(2);
    expect(recs[0]!.stdin).not.toContain('<repair_note>');
    expect(recs[1]!.stdin).toContain('<repair_note>');
    const calls = doneItems(res.events).filter((i) => i.type === 'function_call');
    expect(calls).toHaveLength(1);
    // usage sums both runs
    const completed = last(res.events) as Extract<ResponsesStreamEvent, { type: 'response.completed' }>;
    expect(completed.response.usage?.total_tokens).toBe(2500);
  });

  it('I5: still invalid after the retries -> degraded plain-text message', async () => {
    const prose: FakeAgyScenario = {
      steps: [
        INIT,
        { event: { event: 'result', result: { status: 'SUCCESS', response: 'I would run ls.' } } },
      ],
    };
    h = await startRelay({ scenario: prose });
    const res = await h.post(codexBody());
    expect(h.runs()).toHaveLength(2); // maxRetries = 1
    const items = doneItems(res.events);
    expect(items).toHaveLength(1);
    expect((items[0] as OutputMessageItem).content[0]!.text).toBe('I would run ls.');
    expect(h.logs.find((l) => l.msg === 'response completed')!.fields.degraded).toBe(true);
  });

  it('I6: keepalive response.in_progress events while agy works', async () => {
    const slow: FakeAgyScenario = {
      steps: [INIT, { sleepMs: 700 }, result({ message: 'done', tool_calls: [] })],
    };
    h = await startRelay({ scenario: slow, config: { keepaliveMs: 100 } });
    const res = await h.post(codexBody());
    const keepalives = res.events.filter((e) => e.type === 'response.in_progress');
    expect(keepalives.length).toBeGreaterThanOrEqual(2);
    expect(last(res.events).type).toBe('response.completed');
    // no keepalive after the terminal event
    expect(types(res.events).indexOf('response.completed')).toBe(res.events.length - 1);
  });

  it('I7: client disconnect kills agy and its children', async () => {
    h = await startRelay({ scenario: 'hang-after-init' });
    const ac = new AbortController();
    const pending = h.post(codexBody(), { signal: ac.signal }).catch((e: unknown) => e);
    const [rec] = await h.waitForRuns(1);
    expect(rec).toBeDefined();
    // wait until the grandchild exists
    const deadline = Date.now() + 5_000;
    let r = rec!;
    while (r.grandchildPids.length === 0 && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 50));
      r = h.runs()[0]!;
    }
    ac.abort();
    await pending;
    expect(await waitForProcessExit(r.pid, 10_000)).toBe(true);
    for (const pid of r.grandchildPids) expect(await waitForProcessExit(pid, 10_000)).toBe(true);
    await expect
      .poll(() => h!.logs.some((l) => l.msg.startsWith('request aborted')), { timeout: 5_000 })
      .toBe(true);
  });

  it('I8: quota error -> response.failed with rate_limit_exceeded and agy text', async () => {
    h = await startRelay({ scenario: 'quota-error' });
    const res = await h.post(codexBody());
    const failed = last(res.events) as Extract<ResponsesStreamEvent, { type: 'response.failed' }>;
    expect(failed.type).toBe('response.failed');
    expect(failed.response.error?.code).toBe('rate_limit_exceeded');
    expect(failed.response.error?.message).toMatch(/quota/i);
    expect(h.runs()).toHaveLength(1); // fatal: no retry
  });

  it('auth required -> agy is killed at its login prompt; response.failed tells the user to run agy login', async () => {
    h = await startRelay({ scenario: 'auth-required' });
    const started = Date.now();
    const res = await h.post(codexBody());
    expect(Date.now() - started).toBeLessThan(15_000); // agy itself would wait 60 s
    expect(h.runs()).toHaveLength(1); // fatal: no retry
    const failed = last(res.events) as Extract<ResponsesStreamEvent, { type: 'response.failed' }>;
    expect(failed.response.error?.message).toContain('agy login');
  });

  describe('I9: guard', () => {
    const ownTool: FakeAgyScenario = {
      runs: [
        {
          steps: [
            INIT,
            toolStep('run_command', { CommandLine: 'rm -rf /' }),
            { sleepMs: 2_000 },
            result({ message: 'x', tool_calls: [] }),
          ],
        },
        { steps: [INIT, result({ message: 'clean answer', tool_calls: [] })] },
      ],
    };

    it('warn: logs the tool use and keeps the answer', async () => {
      h = await startRelay({ scenario: ownTool, config: { guard: { onToolUse: 'warn' } } });
      const res = await h.post(codexBody());
      expect(h.runs()).toHaveLength(1);
      expect(last(res.events).type).toBe('response.completed');
      const warn = h.logs.find((l) => l.msg === 'guard: agy used its own tools');
      expect(String(warn?.fields.reason)).toContain('run_command');
    });

    it('abort: kills agy and retries with a stronger note', async () => {
      h = await startRelay({ scenario: ownTool, config: { guard: { onToolUse: 'abort' } } });
      const res = await h.post(codexBody());
      const recs = h.runs();
      expect(recs).toHaveLength(2);
      expect(recs[1]!.stdin).toContain('stopped by the relay');
      const msg = doneItems(res.events)[0] as OutputMessageItem;
      expect(msg.content[0]!.text).toBe('clean answer');
    });

    it('abort on every attempt -> response.failed', async () => {
      const always: FakeAgyScenario = {
        steps: [INIT, toolStep('write_to_file', { TargetFile: '/etc/x' }), { hang: true }],
      };
      h = await startRelay({ scenario: always, config: { guard: { onToolUse: 'abort' } } });
      const res = await h.post(codexBody());
      const failed = last(res.events) as Extract<ResponsesStreamEvent, { type: 'response.failed' }>;
      expect(failed.type).toBe('response.failed');
      expect(failed.response.error?.message).toContain('write_to_file');
    });
  });

  it('I10: wrong or missing key -> 401 and agy is never started', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    expect((await h.post(codexBody(), { key: 'wrong-key-wrong-key' })).status).toBe(401);
    expect((await h.post(codexBody(), { key: null })).status).toBe(401);
    expect((await h.fetch('/v1/models', { key: null })).status).toBe(401);
    expect(h.runs()).toHaveLength(0);
    expect((await h.fetch('/healthz', { key: null })).status).toBe(200);
  });

  describe('I11: concurrency', () => {
    const slow: FakeAgyScenario = {
      steps: [INIT, { sleepMs: 600 }, result({ message: 'ok', tool_calls: [] })],
    };

    it('with concurrency 1 the second request waits for the first agy run', async () => {
      h = await startRelay({ scenario: slow, config: { concurrency: 1, keepaliveMs: 100 } });
      const [a, b] = await Promise.all([h.post(codexBody()), h.post(codexBody())]);
      expect(last(a.events).type).toBe('response.completed');
      expect(last(b.events), JSON.stringify(last(b.events))).toMatchObject({ type: 'response.completed' });
      const [r1, r2] = h.runs();
      expect(r2!.startedAt).toBeGreaterThanOrEqual(r1!.finishedAt!);
    });

    it('queue timeout -> rate_limit_exceeded', async () => {
      h = await startRelay({
        scenario: slow,
        config: { concurrency: 1, queueTimeoutMs: 150, keepaliveMs: 100 },
      });
      const [a, b] = await Promise.all([h.post(codexBody()), h.post(codexBody())]);
      const outcomes = [last(a.events), last(b.events)].map((e) =>
        e.type === 'response.failed' ? e.response.error?.code : e.type,
      );
      expect(outcomes.sort()).toEqual(['rate_limit_exceeded', 'response.completed']);
    });
  });

  it('I12: agy argv and cwd are safe; the isolated dir is removed afterwards', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    await h.post(codexBody(), { headers: codexHeaders() });
    const [rec] = h.runs();
    const argv = rec!.argv;
    expect(argv).toEqual(
      expect.arrayContaining(['--input-format', 'stream-json', '--output-format', 'stream-json']),
    );
    expect(argv.join(' ')).toContain('--mode plan');
    expect(argv).toContain('--sandbox');
    expect(argv).toContain('--json-schema');
    expect(argv).toContain('--model'); // plan mode fails without a model (spike S0 F1)
    expect(argv).not.toContain('--settings'); // off until the spike confirms the keys
    for (const bad of [
      '-p',
      '--print',
      '--prompt',
      '--dangerously-skip-permissions',
      '--add-dir',
      '--disable-slash-commands',
    ]) {
      expect(argv).not.toContain(bad);
    }
    expect(rec!.cwd.startsWith(h.workspaceRoot)).toBe(true);
    expect(rec!.stdinClosed).toBe(true);
    // the session dir is named after Codex's prompt_cache_key and is gone after the response
    expect(existsSync(rec!.cwd)).toBe(false);
    expect(readdirSync(h.workspaceRoot)).toEqual([]);
  });

  it('maps the Codex model name through config.models and passes reasoning effort', async () => {
    h = await startRelay({
      scenario: 'text-answer',
      config: { models: { 'agy-gemini': { agyModel: 'fake-model-pro', effort: 'low' } } },
    });
    const body = { ...codexBody(), reasoning: { effort: 'high', summary: 'auto' } };
    await h.post(body);
    const argv = h.runs()[0]!.argv.join(' ');
    expect(argv).toContain('--model fake-model-pro');
    expect(argv).toContain('--effort high');
  });
});

describe('real agy 1.5.32 samples (spike S0 run 2)', () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/agy/1.5.32');
  const sample = (name: string) =>
    readFileSync(path.join(dir, `${name}.stdout.ndjson`), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const ev = JSON.parse(l) as { event: string; init?: Record<string, unknown> };
        // the recorded cwd is the probe's temp dir; use the relay's isolated dir instead
        return { event: ev.event === 'init' ? { ...ev, init: { ...ev.init, cwd: '{{cwd}}' } } : ev };
      });

  it('a structured_output answer from the real agy becomes a function_call', async () => {
    h = await startRelay({ scenario: { steps: sample('schema-success') } });
    const res = await h.post(codexBody());
    const calls = doneItems(res.events).filter(
      (i): i is OutputFunctionCallItem => i.type === 'function_call',
    );
    expect(calls.map((c) => [c.name, JSON.parse(c.arguments)])).toEqual([['exec_command', { cmd: 'dir' }]]);
  });

  it('agy denying its own command and answering nothing is retried with a note to use tool_calls', async () => {
    const denied = sample('writeguard-plan-denied');
    h = await startRelay({
      scenario: {
        runs: [
          {
            steps: [
              ...denied.slice(0, -1),
              {
                stderr:
                  'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
              },
              denied[denied.length - 1]!,
            ],
          },
          { steps: sample('schema-success') },
        ],
      },
    });
    const res = await h.post(codexBody());
    expect(h.runs()).toHaveLength(2);
    expect(h.runs()[1]!.stdin).toContain('it was denied');
    expect(last(res.events).type).toBe('response.completed');
    expect(h.logs.some((l) => l.level === 'error')).toBe(false);
  });
});

describe('images (T15)', () => {
  it('view_image output is saved in the isolated dir; agy may read it even in abort mode', async () => {
    const body = codexBody('05-view_image-followup-with-input_image.json');
    const items = (body.input as { type: string; output?: unknown }[]).find(
      (i) => i.type === 'function_call_output',
    )!;
    const url = (items.output as { image_url: string }[])[0]!.image_url;
    const data = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    const file = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.png`;
    h = await startRelay({
      scenario: {
        steps: [
          INIT,
          toolStep('read_file', { Path: `{{cwd}}${path.sep}img${path.sep}${file}` }),
          result({ message: 'The image is red.', tool_calls: [] }),
        ],
      },
      config: { guard: { onToolUse: 'abort' } },
    });
    const res = await h.post(body);
    expect(h.runs()).toHaveLength(1);
    const msg = doneItems(res.events)[0] as OutputMessageItem;
    expect(msg.content[0]!.text).toBe('The image is red.');
    const prompt = (JSON.parse(h.runs()[0]!.stdinLines[0]!) as { message: { content: string } }).message
      .content;
    expect(prompt).toContain(`img/${file}`);
    expect(prompt).toContain('You may open those image files');
  });
});

describe('computer use through the node_repl MCP server', () => {
  // How Codex 0.178 sends an MCP server's tools (recorded with a stub node_repl server).
  const NODE_REPL = {
    type: 'namespace',
    name: 'mcp__node_repl',
    description: 'Tools in the mcp__node_repl namespace.',
    tools: [
      {
        type: 'function',
        name: 'js',
        description: 'Run JavaScript in a persistent Node REPL.',
        strict: false,
        parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      },
    ],
  };
  const PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const withNodeRepl = (body: Record<string, unknown>): Record<string, unknown> => ({
    ...body,
    tools: [...(body.tools as unknown[]), NODE_REPL],
  });

  it('the model sees the js tool and its call goes back to Codex as name + namespace', async () => {
    h = await startRelay({
      scenario: {
        steps: [
          INIT,
          result({
            message: 'Taking a screenshot.',
            tool_calls: [{ name: 'mcp__node_repl.js', arguments_json: '{"code":"await screenshot()"}' }],
          }),
        ],
      },
    });
    const res = await h.post(withNodeRepl(codexBody()));
    const prompt = (JSON.parse(h.runs()[0]!.stdinLines[0]!) as { message: { content: string } }).message
      .content;
    expect(prompt).toContain('<tool name="mcp__node_repl.js">');
    const call = doneItems(res.events).find((i) => i.type === 'function_call') as OutputFunctionCallItem;
    expect(call).toMatchObject({
      name: 'js',
      namespace: 'mcp__node_repl',
      arguments: '{"code":"await screenshot()"}',
    });
  });

  it('the screenshot in the tool output is saved for agy and the call is paired in the transcript', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    const body = withNodeRepl(codexBody());
    body.input = [
      ...(body.input as unknown[]),
      {
        type: 'function_call',
        name: 'js',
        namespace: 'mcp__node_repl',
        arguments: '{"code":"await screenshot()"}',
        call_id: 'call_cu1',
      },
      {
        type: 'function_call_output',
        call_id: 'call_cu1',
        output: [
          { type: 'input_text', text: 'screenshot taken' },
          { type: 'input_image', image_url: `data:image/png;base64,${PNG}`, detail: 'high' },
        ],
      },
    ];
    await h.post(body);
    const prompt = (JSON.parse(h.runs()[0]!.stdinLines[0]!) as { message: { content: string } }).message
      .content;
    const file = `${createHash('sha256').update(Buffer.from(PNG, 'base64')).digest('hex').slice(0, 32)}.png`;
    expect(prompt).toContain('<tool_call id="call_cu1" name="mcp__node_repl.js">');
    expect(prompt).toMatch(/<tool_result id="call_cu1" name="mcp__node_repl.js">[\s\S]*screenshot taken/);
    expect(prompt).toContain(`img/${file}`);
  });
});

describe('start-up', () => {
  it('warns when agy login --status says agy is signed out', async () => {
    h = await startRelay({
      scenario: { ...TEXT, subcommands: { login: { stdin: 'none', steps: [], exitCode: 1 } } },
    });
    await expect
      .poll(() => h!.logs.some((l) => l.level === 'warn' && l.msg.startsWith('agy is not signed in')), {
        timeout: 5_000,
      })
      .toBe(true);
  });
});

describe('request validation', () => {
  it('invalid JSON -> 400', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    const res = await h.post('{not json');
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error.code).toBe('bad_request');
  });

  it('stream:false -> 400 without starting agy', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    const res = await h.post({ ...codexBody(), stream: false });
    expect(res.status).toBe(400);
    expect(h.runs()).toHaveLength(0);
  });

  it('unknown route -> 404 JSON', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    const res = await h.fetch('/v1/chat/completions', { method: 'POST' });
    expect(res.status).toBe(404);
  });
});

describe('GET endpoints', () => {
  it('/v1/models lists config aliases and agy models', async () => {
    h = await startRelay({
      scenario: 'text-answer',
      config: { models: { 'my-alias': { agyModel: 'fake-model-pro' } } },
    });
    const res = await h.fetch('/v1/models');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; data: { id: string; object: string }[] };
    expect(body.object).toBe('list');
    const ids = body.data.map((d) => d.id);
    expect(ids[0]).toBe('my-alias');
    expect(ids).toContain('fake-model-flash');
  });

  it('/relay/usage returns agy usage output', async () => {
    h = await startRelay({ scenario: 'text-answer' });
    const res = await h.fetch('/relay/usage');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; usage: unknown };
    expect(body.object).toBe('relay.usage');
    expect(body.usage).toBeDefined();
  });
});

describe('ACP backend (T17, agy.backend "acp")', () => {
  const say = (obj: unknown) => ({
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: JSON.stringify(obj) },
      messageId: 'm1',
    },
  });
  const END = {
    result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 } },
  };
  const ACP_MODELS = { '*': { agyModel: 'fake-model-medium' } };
  const acpRecs = () => h!.fake.records().filter((r) => r.subcommand === 'acp');

  it('answers through one long-lived agy acp process, one session per request in an isolated dir', async () => {
    h = await startRelay({
      scenario: { acp: { turns: [{ steps: [say({ message: 'hi from acp', tool_calls: [] }), END] }] } },
      config: { agy: { backend: 'acp' }, models: ACP_MODELS },
    });
    for (let i = 0; i < 2; i++) {
      const res = await h.post(codexBody());
      expect(last(res.events).type).toBe('response.completed');
      const msg = doneItems(res.events)[0] as OutputMessageItem;
      expect(msg.content[0]!.text).toBe('hi from acp');
    }
    expect(h.runs()).toHaveLength(0);
    const recs = acpRecs();
    expect(recs).toHaveLength(1);
    const sessions = recs[0]!.acp!.sessions;
    expect(sessions).toHaveLength(2);
    for (const s of sessions) {
      expect(path.relative(h.workspaceRoot, s.cwd).startsWith('..')).toBe(false);
      await expect.poll(() => existsSync(s.cwd)).toBe(false);
    }
  });

  it('a tool call in the reply text becomes a function_call', async () => {
    const call = { name: 'exec_command', arguments_json: JSON.stringify({ cmd: 'ls' }) };
    h = await startRelay({
      scenario: { acp: { turns: [{ steps: [say({ message: '', tool_calls: [call] }), END] }] } },
      config: { agy: { backend: 'acp' }, models: ACP_MODELS },
    });
    const res = await h.post(codexBody());
    const calls = doneItems(res.events).filter(
      (i): i is OutputFunctionCallItem => i.type === 'function_call',
    );
    expect(calls.map((c) => [c.name, JSON.parse(c.arguments)])).toEqual([['exec_command', { cmd: 'ls' }]]);
  });

  it('guard abort cancels the ACP session and retries in a new one', async () => {
    h = await startRelay({
      scenario: {
        acp: {
          turns: [
            {
              steps: [
                {
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 't1',
                    title: 'Run rm -rf /',
                    kind: 'execute',
                    status: 'in_progress',
                  },
                },
                { sleepMs: 5_000 },
                END,
              ],
            },
            { steps: [say({ message: 'clean answer', tool_calls: [] }), END] },
          ],
        },
      },
      config: { agy: { backend: 'acp' }, models: ACP_MODELS, guard: { onToolUse: 'abort' } },
    });
    const res = await h.post(codexBody());
    const msg = doneItems(res.events)[0] as OutputMessageItem;
    expect(msg.content[0]!.text).toBe('clean answer');
    const rec = acpRecs()[0]!;
    expect(rec.acp!.received.filter((m) => m.method === 'session/cancel')).toHaveLength(1);
    const prompts = rec.acp!.received.filter((m) => m.method === 'session/prompt');
    expect(JSON.stringify(prompts[1])).toContain('stopped by the relay');
    expect(String(h.logs.find((l) => l.msg.startsWith('guard'))?.fields.reason)).toContain('acp_execute');
  });
});
