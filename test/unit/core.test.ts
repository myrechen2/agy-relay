import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sequentialIds } from '../../src/codec/index.js';
import { Semaphore, addUsage, createRelayCore, resolveModel } from '../../src/core/index.js';
import type { Recorder, RelayCore } from '../../src/core/index.js';
import { DEFAULT_CONFIG, RelayError } from '../../src/types/index.js';
import type {
  AgyBackend,
  AgyEvent,
  AgyResult,
  AgyRunSpec,
  RelayConfig,
  ResponsesStreamEvent,
} from '../../src/types/index.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-core-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function config(over: Partial<RelayConfig> = {}): RelayConfig {
  return { ...structuredClone(DEFAULT_CONFIG), workspaceRoot: root, keepaliveMs: 1000, ...over };
}

type Step = (spec: AgyRunSpec, onEvent: (e: AgyEvent) => void) => Promise<AgyResult>;

/** In-memory backend: the n-th run uses steps[n] (the last one repeats). */
function stubBackend(steps: Step[]): AgyBackend & { specs: AgyRunSpec[] } {
  const specs: AgyRunSpec[] = [];
  return {
    specs,
    run(spec, onEvent) {
      specs.push(spec);
      const step = steps[Math.min(specs.length - 1, steps.length - 1)]!;
      return step(spec, onEvent);
    },
    listModels: async () => ['m1'],
    usage: async () => ({ ok: true }),
  };
}

const ok =
  (out: unknown, usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }): Step =>
  async () => ({
    conversationId: 'c',
    status: 'SUCCESS',
    response: JSON.stringify(out),
    structuredOutput: out,
    usage,
    exitCode: 0,
  });

const body = (over: Record<string, unknown> = {}) => ({
  model: 'gpt-x',
  stream: true,
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  tools: [
    {
      type: 'function',
      name: 'exec_command',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    },
    { type: 'function', name: 'list_agent_models', parameters: { type: 'object', properties: {} } },
  ],
  prompt_cache_key: 'sess-1',
  ...over,
});

async function runOnce(core: RelayCore, b: unknown = body(), signal = new AbortController().signal) {
  const events: ResponsesStreamEvent[] = [];
  const outcome = await core.run(core.prepare(b), (e) => void events.push(e), signal);
  return { events, outcome };
}

describe('Semaphore', () => {
  it('grants in FIFO order and times out waiters', async () => {
    const s = new Semaphore(1);
    const r1 = await s.acquire(0);
    const order: number[] = [];
    const p2 = s.acquire(0).then((r) => (order.push(2), r));
    const p3 = s.acquire(0).then((r) => (order.push(3), r));
    expect(s.waiting).toBe(2);
    r1();
    (await p2)();
    (await p3)();
    expect(order).toEqual([2, 3]);
    expect(s.running).toBe(0);

    const hold = await s.acquire(0);
    await expect(s.acquire(20)).rejects.toMatchObject({ code: 'queue_timeout' });
    expect(s.waiting).toBe(0);
    hold();
  });

  it('removes an aborted waiter', async () => {
    const s = new Semaphore(1);
    const hold = await s.acquire(0);
    const ac = new AbortController();
    const p = s.acquire(0, ac.signal);
    ac.abort(new Error('gone'));
    await expect(p).rejects.toThrow('gone');
    expect(s.waiting).toBe(0);
    hold();
    hold(); // double release is a no-op
    expect(s.running).toBe(0);
  });
});

describe('helpers', () => {
  it('resolveModel maps aliases and lets reasoning.effort win', () => {
    const c = config({ models: { a: { agyModel: 'real-a', effort: 'low' } } });
    expect(resolveModel(c, 'a', undefined)).toEqual({ agyModel: 'real-a', effort: 'low' });
    expect(resolveModel(c, 'a', 'high')).toEqual({ agyModel: 'real-a', effort: 'high' });
    expect(resolveModel(c, 'other', undefined)).toEqual({ agyModel: 'other' });
    const withDefault = config({ models: { a: { agyModel: 'real-a' }, '*': { agyModel: 'fallback' } } });
    expect(resolveModel(withDefault, 'gpt-5', undefined)).toEqual({ agyModel: 'fallback' });
    expect(resolveModel(withDefault, 'a', undefined)).toEqual({ agyModel: 'real-a' });
  });

  it('resolveModel turns the effort into the level suffix of agy model ids', () => {
    const c = config({ models: { '*': { agyModel: 'gemini-4-hydrogen-medium' } } });
    // the reported bug: never --model ...-medium together with --effort low
    expect(resolveModel(c, 'gpt-6.3-astra', 'low')).toEqual({ agyModel: 'gemini-4-hydrogen-low' });
    expect(resolveModel(c, 'gpt-6.3-astra', 'max')).toEqual({ agyModel: 'gemini-4-hydrogen-xhigh' });
    expect(resolveModel(c, 'gpt-6.3-astra', undefined)).toEqual({ agyModel: 'gemini-4-hydrogen-medium' });
    // an agy model id from the Codex catalog is used as is, not through "*"
    expect(resolveModel(c, 'claude-opus-5-5-medium', 'high')).toEqual({ agyModel: 'claude-opus-5-5-high' });
    expect(resolveModel(c, 'gemini-4-neon-high', undefined)).toEqual({ agyModel: 'gemini-4-neon-high' });
    // a configured effort counts too; models without a suffix still get --effort
    const e = config({
      models: { fast: { agyModel: 'gemini-4-neon-high', effort: 'low' }, o: { agyModel: 'orch' } },
    });
    expect(resolveModel(e, 'fast', undefined)).toEqual({ agyModel: 'gemini-4-neon-low' });
    expect(resolveModel(e, 'o', 'high')).toEqual({ agyModel: 'orch', effort: 'high' });
  });

  it('addUsage sums optional fields', () => {
    expect(addUsage(undefined, undefined)).toBeUndefined();
    expect(
      addUsage(
        { input_tokens: 1, output_tokens: 2, total_tokens: 3, thinking_tokens: 1 },
        { input_tokens: 1, output_tokens: 1, total_tokens: 2, cache_read_tokens: 5 },
      ),
    ).toEqual({
      input_tokens: 2,
      output_tokens: 3,
      total_tokens: 5,
      thinking_tokens: 1,
      cache_read_tokens: 5,
    });
  });
});

describe('createRelayCore', () => {
  it('prepare() applies the allowlist and throws bad_request for invalid bodies', () => {
    const core = createRelayCore({ config: config(), backend: stubBackend([ok({})]) });
    const p = core.prepare(body());
    expect(p.request.tools.map((t) => t.name)).toEqual(['exec_command']);
    expect(p.droppedTools).toEqual(['list_agent_models']);
    expect(() => core.prepare({ model: 'x', stream: false, input: [] })).toThrow(RelayError);
  });

  it('runs agy with guard flags, schema file and mapped model, then streams the decision', async () => {
    const backend = stubBackend([
      ok({ message: '', tool_calls: [{ name: 'exec_command', arguments_json: '{"cmd":"ls"}' }] }),
    ]);
    const core = createRelayCore({
      config: config({ models: { 'gpt-x': { agyModel: 'g' } } }),
      backend,
      ids: sequentialIds(),
    });
    const { events, outcome } = await runOnce(core);
    expect(outcome.status).toBe('completed');
    const spec = backend.specs[0]!;
    expect(spec.mode).toBe('plan');
    expect(spec.sandbox).toBe(true);
    expect(spec.model).toBe('g');
    expect(spec.jsonSchemaPath).toMatch(/contract-[0-9a-f]+\.schema\.json$/);
    expect(spec.cwd.startsWith(root)).toBe(true);
    expect(events.map((e) => e.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.output_item.done',
      'response.completed',
    ]);
  });

  it('a retryable agy error is retried, and after the last retry fails the request (Codex retries)', async () => {
    const err: Step = async () => ({
      conversationId: '',
      status: 'ERROR',
      response: '',
      error: 'socket hang up',
      exitCode: 1,
    });
    const backend = stubBackend([err]);
    const core = createRelayCore({ config: config(), backend });
    const { events, outcome } = await runOnce(core);
    expect(backend.specs).toHaveLength(2);
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('agy_failed');
    const last = events[events.length - 1]!;
    expect(last.type).toBe('response.failed');
  });

  it('agy timeout becomes response.failed with server_error', async () => {
    const timeout: Step = async () => {
      throw new RelayError('agy_timeout', 'agy did not finish within 10 ms');
    };
    const core = createRelayCore({ config: config(), backend: stubBackend([timeout]) });
    const { events } = await runOnce(core);
    const last = events[events.length - 1] as Extract<ResponsesStreamEvent, { type: 'response.failed' }>;
    expect(last.response.error?.code).toBe('server_error');
  });

  it('a send() that throws counts as a disconnect and aborts agy', async () => {
    let seenSignal: AbortSignal | undefined;
    const hang: Step = (spec) =>
      new Promise((_, reject) => {
        seenSignal = spec.signal;
        spec.signal.addEventListener('abort', () => reject(spec.signal.reason));
      });
    const core = createRelayCore({ config: config({ keepaliveMs: 20 }), backend: stubBackend([hang]) });
    let n = 0;
    const outcome = await core.run(
      core.prepare(body()),
      () => {
        if (++n > 2) throw new Error('EPIPE');
      },
      new AbortController().signal,
    );
    expect(outcome.status).toBe('aborted');
    expect(seenSignal?.aborted).toBe(true);
  });

  it('a throwing recorder never breaks the request', async () => {
    const recorder: Recorder = {
      begin: () => ({
        prompt() {
          throw new Error('disk full');
        },
        agyEvent() {},
        result() {},
        sse() {},
        finish() {},
      }),
    };
    const core = createRelayCore({
      config: config(),
      backend: stubBackend([ok({ message: 'hi', tool_calls: [] })]),
      recorder,
    });
    const { outcome } = await runOnce(core);
    expect(outcome.status).toBe('completed');
  });

  it('listModels falls back to aliases when agy models fails; usage is cached', async () => {
    let usageCalls = 0;
    const backend: AgyBackend = {
      run: ok({}),
      listModels: async () => {
        throw new Error('no agy');
      },
      usage: async () => ({ n: ++usageCalls }),
    };
    const core = createRelayCore({ config: config({ models: { a: { agyModel: 'x' } } }), backend });
    expect(await core.listModels()).toEqual(['a']);
    expect(await core.usage()).toEqual({ n: 1 });
    expect(await core.usage()).toEqual({ n: 1 });
  });
});
