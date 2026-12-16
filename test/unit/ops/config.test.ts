import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/types/index.js';
import { ConfigError, loadConfig, mergeConfig, validateConfig } from '../../../src/ops/index.js';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-config-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function write(name: string, value: unknown): string {
  const p = path.join(tmp, name);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
  return p;
}

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
}

describe('validateConfig', () => {
  it('accepts the defaults', () => {
    expect(validateConfig(DEFAULT_CONFIG)).toEqual([]);
  });

  it('reports every problem with its path', () => {
    const bad = mergeConfig(DEFAULT_CONFIG, {
      listen: { host: '0.0.0.0', port: 70000 },
      agy: {
        mode: 'auto',
        backend: 'http',
        extraArgs: ['--dangerously-skip-permissions', '--add-dir=C:\\repo'],
      },
      guard: { onToolUse: 'ignore' },
      keepaliveMs: 20_000,
      models: { m: { agyModel: '', effort: 'huge', extra: 1 } },
      typo: true,
    });
    const problems = validateConfig(bad);
    for (const p of [
      'typo: unknown setting',
      'listen.host',
      'listen.port',
      'agy.mode',
      'agy.backend',
      'agy.extraArgs: --dangerously-skip-permissions is not allowed',
      'agy.extraArgs: --add-dir is not allowed',
      'guard.onToolUse',
      'keepaliveMs',
      'models.m.agyModel',
      'models.m.effort',
      'models.m.extra: unknown setting',
    ]) {
      expect(problems.some((x) => x.startsWith(p))).toBe(true);
    }
  });
});

describe('mergeConfig', () => {
  it('deep-merges objects, replaces arrays and does not mutate the base', () => {
    const merged = mergeConfig(DEFAULT_CONFIG, {
      listen: { port: 9000 },
      tools: { allow: ['exec_command'] },
    });
    expect(merged.listen).toEqual({ host: '127.0.0.1', port: 9000 });
    expect(merged.tools.allow).toEqual(['exec_command']);
    expect(DEFAULT_CONFIG.listen.port).toBe(8787);
  });
});

describe('loadConfig', () => {
  it('runs on defaults when no file exists', () => {
    const { config, source } = loadConfig({ cwd: tmp, env: {} });
    expect(source).toBeUndefined();
    expect(config.listen).toEqual(DEFAULT_CONFIG.listen);
    expect(config.record.dir).toBe(path.join(tmp, 'recordings'));
  });

  it('reads ./agy-relay.config.json (with a BOM, as Notepad writes it)', () => {
    const p = write('agy-relay.config.json', '\uFEFF' + JSON.stringify({ listen: { port: 9001 } }));
    const { config, source } = loadConfig({ cwd: tmp, env: {} });
    expect(source).toBe(p);
    expect(config.listen.port).toBe(9001);
  });

  it('falls back to <stateDir>/config.json', () => {
    const p = write('state/config.json', { concurrency: 2 });
    const { config, source } = loadConfig({ cwd: tmp, env: {}, stateDir: path.join(tmp, 'state') });
    expect(source).toBe(p);
    expect(config.concurrency).toBe(2);
  });

  it('resolves relative paths against the config file', () => {
    write('cfg/my.json', { record: { dir: 'rec' }, workspaceRoot: 'ws', agy: { path: 'bin/agy.exe' } });
    const { config } = loadConfig({ cwd: tmp, env: {}, file: 'cfg/my.json' });
    expect(config.record.dir).toBe(path.join(tmp, 'cfg', 'rec'));
    expect(config.workspaceRoot).toBe(path.join(tmp, 'cfg', 'ws'));
    expect(config.agy.path).toBe(path.join(tmp, 'cfg', 'bin', 'agy.exe'));
  });

  it('keeps a bare agy name for PATH lookup', () => {
    expect(loadConfig({ cwd: tmp, env: {} }).config.agy.path).toBe('agy');
  });

  it('applies env vars over the file and overrides over env', () => {
    write('agy-relay.config.json', { listen: { port: 9001 }, logPrompts: false });
    const env = {
      AGY_RELAY_PORT: '9002',
      AGY_RELAY_LOG_PROMPTS: 'true',
      AGY_RELAY_AGY_PATH: 'C:\\agy\\agy.exe',
    };
    const a = loadConfig({ cwd: tmp, env });
    expect(a.config.listen.port).toBe(9002);
    expect(a.config.logPrompts).toBe(true);
    const b = loadConfig({ cwd: tmp, env, overrides: { listen: { port: 9003 } } });
    expect(b.config.listen.port).toBe(9003);
  });

  it('honours AGY_RELAY_CONFIG', () => {
    write('elsewhere.json', { concurrency: 3 });
    expect(loadConfig({ cwd: tmp, env: { AGY_RELAY_CONFIG: 'elsewhere.json' } }).config.concurrency).toBe(3);
  });

  it('fails clearly on a missing explicit file, bad JSON, bad values and bad env vars', () => {
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: {}, file: 'nope.json' }))[0]).toMatch(/not found/);
    write('bad.json', '{ "listen": ');
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: {}, file: 'bad.json' }))[0]).toMatch(/cannot parse/);
    write('arr.json', '[]');
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: {}, file: 'arr.json' }))[0]).toMatch(/object/);
    write('val.json', { listen: { host: '0.0.0.0' } });
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: {}, file: 'val.json' }))[0]).toMatch(/loopback/);
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: { AGY_RELAY_PORT: 'abc' } }))[0]).toMatch(
      /AGY_RELAY_PORT/,
    );
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: { AGY_RELAY_HOST: '0.0.0.0' } }))[0]).toMatch(
      /loopback/,
    );
    expect(problemsOf(() => loadConfig({ cwd: tmp, env: { AGY_RELAY_LOG_PROMPTS: 'maybe' } }))[0]).toMatch(
      /LOG_PROMPTS/,
    );
  });
});
