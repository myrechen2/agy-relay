import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createFakeAgy, listSyntheticScenarios, syntheticScenarioPath } from '../kit/fake-agy.js';
import type { FakeAgy, FakeAgyScenario } from '../kit/fake-agy.js';

/** Runs fake-agy directly (without the backend) and collects its output. */
function runFake(fake: FakeAgy, args: string[], stdin?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(fake.command, [...fake.prefixArgs, ...args], {
      env: { ...process.env, ...fake.env },
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}

const SJ = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
const line = (content: unknown) => JSON.stringify({ event: 'user', message: { content } }) + '\n';

describe('fake-agy', () => {
  let fake: FakeAgy | undefined;
  afterEach(async () => {
    await fake?.cleanup();
    fake = undefined;
  });

  it('every synthetic scenario is valid JSON with steps or runs', () => {
    const names = listSyntheticScenarios();
    expect(names.length).toBeGreaterThanOrEqual(10);
    for (const n of names) {
      const s = JSON.parse(readFileSync(syntheticScenarioPath(n), 'utf8')) as FakeAgyScenario;
      expect(typeof s.description, n).toBe('string');
      expect(Array.isArray(s.steps) || Array.isArray(s.runs), n).toBe(true);
    }
  });

  it('replays a scenario and records argv, cwd and stdin', async () => {
    fake = createFakeAgy('text-answer');
    const r = await runFake(fake, [...SJ, '--mode', 'plan'], line('héllo 你好'));
    expect(r.code).toBe(0);
    const events = r.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string });
    expect(events.map((e) => e.event)).toEqual([
      'init',
      'step_update',
      'step_update',
      'step_update',
      'result',
    ]);
    const [rec] = fake.records();
    expect(rec?.argv).toEqual([...SJ, '--mode', 'plan']);
    expect(rec?.stdinClosed).toBe(true);
    expect(rec?.stdinLines).toEqual([line('héllo 你好').trim()]);
    expect(rec?.exitCode).toBe(0);
  });

  it('echoes the prompt by default (no scenario)', async () => {
    fake = createFakeAgy();
    const r = await runFake(fake, SJ, line('ping'));
    const result = JSON.parse(r.stdout.trim().split('\n').pop()!) as { result: { response: string } };
    expect(result.result.response).toBe('ping');
  });

  it.each([['-p'], ['--print'], ['-print'], ['--dangerously-skip-permissions'], ['--prompt=hi']])(
    'refuses the forbidden flag %s',
    async (flag) => {
      fake = createFakeAgy();
      const r = await runFake(fake, [...SJ, flag], line('x'));
      expect(r.code).toBe(99);
      expect(r.stderr).toContain('forbidden flag');
    },
  );

  it('mirrors agy input validation', async () => {
    fake = createFakeAgy();
    expect((await runFake(fake, ['--input-format', 'stream-json'], line('x'))).code).toBe(2);
    expect((await runFake(fake, SJ, 'not json\n')).code).toBe(1);
    expect((await runFake(fake, SJ, '{"message":{"content":"x"}}\n')).code).toBe(1);
    expect((await runFake(fake, SJ, line([{ type: 'image', data: 'x' }]))).code).toBe(1);
    expect((await runFake(fake, SJ, line([{ type: 'text', text: 'ok' }]))).code).toBe(0);
  });

  it('uses runs[] in order and repeats the last one', async () => {
    fake = createFakeAgy('contract-retry');
    const responses: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await runFake(fake, SJ, line('x'));
      const last = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
        result: { structured_output?: unknown };
      };
      responses.push(last.result.structured_output ? 'valid' : 'prose');
    }
    expect(responses).toEqual(['prose', 'valid', 'valid']);
    expect(fake.records().map((r) => r.runIndex)).toEqual([0, 1, 2]);
  });

  it('answers agy models / agy usage, overridable per scenario', async () => {
    fake = createFakeAgy();
    expect((await runFake(fake, ['models'])).stdout).toContain('fake-model-pro');
    expect(JSON.parse((await runFake(fake, ['usage'])).stdout)).toMatchObject({ fake: true });
    await fake.cleanup();
    fake = createFakeAgy({
      subcommands: { models: { stdin: 'none', steps: [{ raw: 'only-1\n' }], exitCode: 0 } },
    });
    expect((await runFake(fake, ['models'])).stdout).toBe('only-1\n');
  });
});
