import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/types/index.js';
import { codexConfigSnippet, defaultStateDir, KEY_FILE_NAME, resolveApiKey } from '../../../src/ops/index.js';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-key-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('resolveApiKey', () => {
  it('prefers the env var named by apiKeyEnv and writes nothing', () => {
    const k = resolveApiKey(DEFAULT_CONFIG, { AGY_RELAY_KEY: '  0123456789abcdef  ' }, tmp);
    expect(k).toEqual({ key: '0123456789abcdef', source: 'env' });
    expect(() => statSync(path.join(tmp, KEY_FILE_NAME))).toThrow();
  });

  it('rejects a too-short env key', () => {
    expect(() => resolveApiKey(DEFAULT_CONFIG, { AGY_RELAY_KEY: 'short' }, tmp)).toThrow(/shorter/);
  });

  it('generates on first run, then reuses the saved key', () => {
    const state = path.join(tmp, 'state');
    const first = resolveApiKey(DEFAULT_CONFIG, {}, state);
    expect(first.source).toBe('generated');
    expect(first.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readFileSync(path.join(state, KEY_FILE_NAME), 'utf8').trim()).toBe(first.key);
    if (process.platform !== 'win32') expect(statSync(path.join(state, KEY_FILE_NAME)).mode & 0o077).toBe(0);
    const second = resolveApiKey(DEFAULT_CONFIG, {}, state);
    expect(second).toMatchObject({ key: first.key, source: 'file' });
  });

  it('replaces an unusable saved key', () => {
    writeFileSync(path.join(tmp, KEY_FILE_NAME), 'x\n');
    expect(resolveApiKey(DEFAULT_CONFIG, {}, tmp).source).toBe('generated');
  });
});

describe('defaultStateDir', () => {
  it('follows AGY_RELAY_HOME, LOCALAPPDATA and XDG_CONFIG_HOME', () => {
    expect(defaultStateDir({ platform: 'win32', env: { AGY_RELAY_HOME: 'D:\\r' }, homedir: 'C:\\u' })).toBe(
      'D:\\r',
    );
    expect(defaultStateDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\u\\L' }, homedir: 'C:\\u' })).toBe(
      'C:\\u\\L\\agy-relay',
    );
    expect(defaultStateDir({ platform: 'linux', env: {}, homedir: '/h' })).toBe('/h/.config/agy-relay');
    expect(defaultStateDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/x' }, homedir: '/h' })).toBe(
      '/x/agy-relay',
    );
  });

  it('never points into ~/.gemini', () => {
    expect(defaultStateDir({ platform: 'linux', env: {}, homedir: '/h' })).not.toContain('.gemini');
  });
});

describe('codexConfigSnippet', () => {
  const cfg = { ...DEFAULT_CONFIG, models: { 'agy-pro': { agyModel: 'gemini-3.1-pro' } } };

  it('matches the provider block from design §2.1', () => {
    const s = codexConfigSnippet(cfg);
    expect(s).toContain('model = "agy-pro"');
    expect(s).toContain('model_provider = "agyrelay"');
    expect(s).toContain('base_url = "http://127.0.0.1:8787/v1"');
    expect(s).toContain('env_key = "AGY_RELAY_KEY"');
    expect(s).toContain('wire_api = "responses"');
    expect(s).toContain('stream_idle_timeout_ms = 600000');
    expect(s).not.toContain('setx');
  });

  it('adds the key with the right command for the platform', () => {
    expect(codexConfigSnippet(cfg, { apiKey: 'K123', platform: 'win32' })).toContain(
      'setx AGY_RELAY_KEY "K123"',
    );
    expect(codexConfigSnippet(cfg, { apiKey: 'K123', platform: 'linux' })).toContain(
      "export AGY_RELAY_KEY='K123'",
    );
  });

  it('honours an explicit model, a custom port and IPv6 loopback', () => {
    const s = codexConfigSnippet({ ...cfg, listen: { host: '::1', port: 9999 } }, { model: 'x"y' });
    expect(s).toContain('model = "x\\"y"');
    expect(s).toContain('base_url = "http://[::1]:9999/v1"');
  });
});
