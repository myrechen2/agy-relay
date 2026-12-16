import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_REQUIRED_MESSAGE, OneShotBackend, parseModelList } from '../../src/backend/index.js';
import { RelayError } from '../../src/types/index.js';
import type { AgyEvent, AgyRunSpec } from '../../src/types/index.js';
import { FAKE_AGY_CMD, createFakeAgy, waitForProcessExit } from '../kit/fake-agy.js';
import type { FakeAgy, FakeAgyScenario } from '../kit/fake-agy.js';

let fake: FakeAgy | undefined;
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-ws-'));
});
afterEach(async () => {
  await fake?.cleanup();
  fake = undefined;
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function setup(
  scenario?: string | FakeAgyScenario,
  extra: Partial<ConstructorParameters<typeof OneShotBackend>[0]> = {},
) {
  fake = createFakeAgy(scenario);
  return new OneShotBackend({ ...fake.backendOptions(), killGraceMs: 500, ...extra });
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

async function runCollect(backend: OneShotBackend, s: AgyRunSpec) {
  const events: AgyEvent[] = [];
  const result = await backend.run(s, (e) => events.push(e));
  return { result, events };
}

describe('OneShotBackend.run', () => {
  it('runs agy in the given cwd with the ADR-001 arguments and the prompt on stdin (I12)', async () => {
    const backend = setup('text-answer');
    const prompt = 'Explain this repo.\n"quotes" and 你好';
    const { result, events } = await runCollect(
      backend,
      spec({ prompt, model: 'fake-model-pro', effort: 'low' }),
    );

    const [rec] = fake!.records();
    expect(path.resolve(rec!.cwd).toLowerCase()).toBe(path.resolve(cwd).toLowerCase());
    expect(rec!.argv).toContain('--mode');
    expect(rec!.argv[rec!.argv.indexOf('--mode') + 1]).toBe('plan');
    expect(rec!.argv).toEqual(expect.arrayContaining(['--sandbox', '--model', 'fake-model-pro']));
    expect(rec!.argv).not.toContain('-p');
    expect(rec!.argv).not.toContain('--dangerously-skip-permissions');
    expect(rec!.stdinClosed).toBe(true);
    expect(rec!.stdinLines).toHaveLength(1);
    expect(JSON.parse(rec!.stdinLines[0]!)).toEqual({ event: 'user', message: { content: prompt } });

    expect(events.map((e) => e.type)).toEqual(['init', 'step', 'step', 'step', 'result']);
    expect(events[0]).toMatchObject({
      type: 'init',
      conversationId: 'conv-fake-1',
      permissionMode: 'request-review',
    });
    expect(result).toMatchObject({
      conversationId: 'conv-fake-1',
      status: 'SUCCESS',
      structuredOutput: { message: 'Hello from fake agy', tool_calls: [] },
      usage: { total_tokens: 1250 },
      exitCode: 0,
    });
    expect(result.synthetic).toBeUndefined();
  });

  it('carries a large non-ASCII prompt through stdin intact', async () => {
    const backend = setup('echo-prompt');
    const prompt = ('上下文 context ✓ ' + 'x'.repeat(97) + '\n').repeat(2_000); // ~230 KB
    const { result } = await runCollect(backend, spec({ prompt }));
    expect(result.response).toBe(prompt);
  });

  it('handles split lines, CRLF, non-JSON noise and split multi-byte characters', async () => {
    const backend = setup('chunked-output');
    const { result, events } = await runCollect(backend, spec());
    expect(events.map((e) => e.type)).toEqual(['init', 'unknown', 'result']);
    expect(events[1]).toEqual({ type: 'unknown', raw: 'Loading agent...' });
    expect(result.response).toBe('你好，世界');
  });

  it('returns ERROR results as results, with the exit code', async () => {
    const backend = setup('quota-error');
    const { result } = await runCollect(backend, spec());
    expect(result).toMatchObject({ status: 'ERROR', exitCode: 1, error: expect.stringContaining('quota') });
    expect(result.synthetic).toBeUndefined();
  });

  it('synthesises an ERROR result from stderr when agy exits without a result', async () => {
    const backend = setup({ steps: [{ stderr: 'error: something broke' }], exitCode: 1 });
    const { result, events } = await runCollect(backend, spec());
    expect(result).toMatchObject({
      status: 'ERROR',
      exitCode: 1,
      synthetic: true,
      error: 'error: something broke',
    });
    expect(result.stderrTail).toContain('something broke');
    expect(events).toContainEqual({ type: 'stderr', line: 'error: something broke' });
  });

  it('kills agy at its browser-login prompt instead of waiting 60 s (spike S0 F3)', async () => {
    const backend = setup('auth-required');
    const started = Date.now();
    const { result } = await runCollect(backend, spec());
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result).toMatchObject({ status: 'ERROR', synthetic: true, error: AUTH_REQUIRED_MESSAGE });
    expect(result.stderrTail).toContain('Authentication required');
  });

  it('synthesises an ERROR result when agy exits 0 silently', async () => {
    const backend = setup({ steps: [], exitCode: 0 });
    const { result } = await runCollect(backend, spec());
    expect(result).toMatchObject({ status: 'ERROR', exitCode: 0, synthetic: true });
    expect(result.error).toContain('without a result');
  });

  it('reports agy tool steps so the guard can audit them (I9)', async () => {
    const backend = setup('own-tool-use');
    const { events } = await runCollect(backend, spec());
    const tools = events.filter((e) => e.type === 'step' && e.stepType === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ toolName: 'list_dir', state: 'ACTIVE' });
  });

  it('kills the process tree and rejects with agy_timeout on timeout', async () => {
    const backend = setup('hang-after-init');
    const started = Date.now();
    const err = await backend.run(spec({ timeoutMs: 800 }), () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayError);
    expect((err as RelayError).code).toBe('agy_timeout');
    expect(Date.now() - started).toBeLessThan(8_000);
    const [rec] = await fake!.waitForRecords(1);
    expect(rec!.grandchildPids).toHaveLength(1);
    expect(await waitForProcessExit(rec!.pid)).toBe(true);
    expect(await waitForProcessExit(rec!.grandchildPids[0]!)).toBe(true);
  });

  it('kills the process tree and rejects with the abort reason when the signal fires (I7)', async () => {
    const backend = setup('hang-after-init');
    const ac = new AbortController();
    const reason = new Error('client disconnected');
    const events: AgyEvent[] = [];
    const p = backend.run(spec({ signal: ac.signal }), (e) => {
      events.push(e);
      if (e.type === 'init') setTimeout(() => ac.abort(reason), 200);
    });
    await expect(p).rejects.toBe(reason);
    expect(events[0]?.type).toBe('init');
    const [rec] = fake!.records();
    expect(await waitForProcessExit(rec!.pid)).toBe(true);
    for (const pid of rec!.grandchildPids) expect(await waitForProcessExit(pid)).toBe(true);
  });

  it('does not start agy when the signal is already aborted', async () => {
    const backend = setup('text-answer');
    const ac = new AbortController();
    ac.abort();
    await expect(backend.run(spec({ signal: ac.signal }), () => {})).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fake!.records()).toHaveLength(0);
  });

  it('stops agy that lingers after its result and still returns the result', async () => {
    const backend = setup('result-then-linger', { postResultGraceMs: 300 });
    const { result } = await runCollect(backend, spec());
    expect(result).toMatchObject({ status: 'SUCCESS', response: 'done' });
    const [rec] = fake!.records();
    expect(await waitForProcessExit(rec!.pid)).toBe(true);
  });

  it('kills agy and rethrows when onEvent throws', async () => {
    const backend = setup('hang-after-init');
    const boom = new Error('guard abort');
    await expect(
      backend.run(spec(), (e) => {
        if (e.type === 'init') throw boom;
      }),
    ).rejects.toBe(boom);
    const [rec] = fake!.records();
    expect(await waitForProcessExit(rec!.pid)).toBe(true);
  });

  it('rejects with agy_failed when the executable does not exist', async () => {
    const backend = new OneShotBackend({ agyPath: path.join(cwd, 'no-such-agy') });
    await expect(backend.run(spec(), () => {})).rejects.toMatchObject({ code: 'agy_failed' });
  });

  it('refuses forbidden extra args at construction', () => {
    expect(
      () => new OneShotBackend({ agyPath: 'agy', extraArgs: ['--dangerously-skip-permissions'] }),
    ).toThrow(RelayError);
  });

  it.runIf(process.platform === 'win32')('can run agy through a .cmd wrapper on Windows', async () => {
    fake = createFakeAgy('single-tool-call');
    const backend = new OneShotBackend({ agyPath: FAKE_AGY_CMD, env: fake.env });
    const { result } = await runCollect(backend, spec({ prompt: 'win "quoted" %PATH% 你好' }));
    expect(result.status).toBe('SUCCESS');
    expect(JSON.parse(fake.records()[0]!.stdinLines[0]!).message.content).toBe('win "quoted" %PATH% 你好');
  });
});

describe('OneShotBackend.listModels / usage', () => {
  it('lists models from `agy models` without -p, outside any repository', async () => {
    const utilityCwd = path.join(cwd, 'util');
    const backend = setup(undefined, { utilityCwd });
    expect(await backend.listModels()).toEqual(['fake-model-pro', 'fake-model-flash']);
    const [rec] = fake!.records();
    expect(rec!.argv).toEqual(['models']);
    expect(path.resolve(rec!.cwd).toLowerCase()).toBe(path.resolve(utilityCwd).toLowerCase());
  });

  it('returns parsed JSON from `agy usage`, or the text', async () => {
    expect(await setup().usage()).toMatchObject({ fake: true });
    await fake!.cleanup();
    const backend = setup({
      subcommands: { usage: { stdin: 'none', steps: [{ raw: 'Quota: 80% left\n' }] } },
    });
    expect(await backend.usage()).toEqual({ text: 'Quota: 80% left' });
  });

  it('rejects with agy_failed and the stderr text when a utility command fails', async () => {
    const backend = setup({
      subcommands: {
        models: { stdin: 'none', steps: [{ stderr: 'timed out waiting for available models' }], exitCode: 1 },
      },
    });
    await expect(backend.listModels()).rejects.toMatchObject({
      code: 'agy_failed',
      message: expect.stringContaining('timed out waiting for available models'),
    });
  });

  it('a utility command that hits the login prompt is killed and rejects with auth_required', async () => {
    const backend = setup({
      subcommands: {
        models: {
          stdin: 'none',
          steps: [
            { stderr: 'Authentication required. Please visit the URL to log in:' },
            { sleepMs: 60_000 },
          ],
        },
      },
    });
    await expect(backend.listModels()).rejects.toMatchObject({ code: 'auth_required' });
  });

  it('loginStatus: exit 0 = signed in, exit 1 = signed out', async () => {
    expect(await setup('text-answer').loginStatus()).toBe(true);
    const out = setup({
      subcommands: { login: { stdin: 'none', steps: [{ raw: 'Not signed in\n' }], exitCode: 1 } },
    });
    expect(await out.loginStatus()).toBe(false);
    const odd = setup({ subcommands: { login: { stdin: 'none', steps: [], exitCode: 7 } } });
    expect(await odd.loginStatus()).toBeUndefined();
  });
});

describe('parseModelList', () => {
  it('parses plain text, bullets, headers and annotations', () => {
    const text =
      'Available models:\n  * gemini-3.1-pro (default)\n  - gemini-3-flash\n\nclaude-sonnet-4.6   Anthropic\n';
    expect(parseModelList(text)).toEqual(['gemini-3.1-pro', 'gemini-3-flash', 'claude-sonnet-4.6']);
  });

  it('parses JSON arrays and {models: [...]}', () => {
    expect(parseModelList('["a-1","b-2"]')).toEqual(['a-1', 'b-2']);
    expect(parseModelList('{"models":[{"name":"m-1"},{"id":"m-2"}]}')).toEqual(['m-1', 'm-2']);
  });
});
