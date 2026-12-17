import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, type CliIo, type ServeContext } from '../../../src/ops/index.js';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-cli-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function io(over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = {
    env: { AGY_RELAY_HOME: path.join(tmp, 'state') },
    cwd: tmp,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    host: { platform: 'win32', env: { AGY_RELAY_HOME: path.join(tmp, 'state') }, homedir: tmp },
    version: '1.2.3',
    ...over,
  };
  return { value, out: () => out.join(''), err: () => err.join('') };
}

describe('runCli', () => {
  it('prints help and version', async () => {
    const a = io();
    expect(await runCli(['help'], a.value)).toBe(0);
    expect(a.out()).toContain('Usage: agy-relay');
    const b = io();
    expect(await runCli(['--version'], b.value)).toBe(0);
    expect(b.out()).toBe('1.2.3\n');
  });

  it('rejects unknown commands and flags with exit code 2', async () => {
    const a = io();
    expect(await runCli(['frobnicate'], a.value)).toBe(2);
    expect(a.err()).toContain('unknown command');
    const b = io();
    expect(await runCli(['--nope'], b.value)).toBe(2);
    const c = io();
    expect(await runCli(['serve', '--log-level', 'loud'], c.value)).toBe(2);
  });

  it('--record and --record-dir turn record mode on', async () => {
    const a = io();
    expect(await runCli(['config', '--record'], a.value)).toBe(0);
    expect((JSON.parse(a.out()) as { record: { enabled: boolean } }).record.enabled).toBe(true);
    const b = io();
    expect(await runCli(['config', '--record-dir', 'recs'], b.value)).toBe(0);
    const rec = (JSON.parse(b.out()) as { record: { enabled: boolean; dir: string } }).record;
    expect(rec).toEqual({ enabled: true, dir: path.join(tmp, 'recs') });
  });

  it('--backend selects the agy backend; unknown kinds are config errors', async () => {
    const a = io();
    expect(await runCli(['config', '--backend', 'acp'], a.value)).toBe(0);
    expect((JSON.parse(a.out()) as { agy: { backend: string } }).agy.backend).toBe('acp');
    const b = io();
    expect(await runCli(['config', '--backend', 'http'], b.value)).toBe(2);
  });

  it('reports config errors with exit code 2', async () => {
    const a = io();
    expect(await runCli(['config', '--host', '0.0.0.0'], a.value)).toBe(2);
    expect(a.err()).toContain('loopback');
  });

  it('config prints the effective config with CLI overrides applied', async () => {
    writeFileSync(path.join(tmp, 'agy-relay.config.json'), JSON.stringify({ listen: { port: 9001 } }));
    const a = io();
    const agy = path.join(tmp, 'agy', 'agy.exe');
    expect(await runCli(['config', '--port', '9100', '--agy', agy], a.value)).toBe(0);
    const cfg = JSON.parse(a.out()) as { listen: { port: number }; agy: { path: string } };
    expect(cfg.listen.port).toBe(9100);
    expect(cfg.agy.path).toBe(agy);
  });

  it('serve prints the Codex snippet with the key only on first run, then starts the server', async () => {
    const startServer = vi.fn(async (_ctx: ServeContext) => {});
    const first = io({ startServer });
    expect(await runCli(['serve'], first.value)).toBe(0);
    expect(first.out()).toContain('First run');
    expect(first.out()).toContain('setx AGY_RELAY_KEY');
    const ctx = startServer.mock.calls[0]?.[0];
    expect(ctx?.apiKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ctx?.config.listen.port).toBe(8787);
    // the log never contains the key
    expect(first.err()).not.toContain(ctx?.apiKey ?? 'missing');

    const second = io({ startServer });
    expect(await runCli([], second.value)).toBe(0);
    expect(second.out()).toBe('');
    expect(startServer.mock.calls[1]?.[0].apiKey).toBe(ctx?.apiKey);
  });

  it('--quiet keeps only warnings and errors, and says once that the relay is listening', async () => {
    const startServer = vi.fn(async (ctx: ServeContext) => {
      ctx.logger.info('request received');
      ctx.logger.warn('agy output rejected');
      ctx.logger.error('unhandled error');
      ctx.onListening?.('http://127.0.0.1:8787/v1');
    });
    const a = io({ startServer });
    expect(await runCli(['serve', '-q'], a.value)).toBe(0);
    expect(a.err()).not.toContain('agy-relay starting');
    expect(a.err()).not.toContain('request received');
    expect(a.err()).toContain('agy output rejected');
    expect(a.err()).toContain('unhandled error');
    expect(a.out()).toContain('agy-relay listening on http://127.0.0.1:8787/v1 (log level warn');

    // an explicit --log-level wins over --quiet
    const b = io({ startServer });
    expect(await runCli(['serve', '--quiet', '--log-level', 'error'], b.value)).toBe(0);
    expect(b.err()).not.toContain('agy output rejected');
    expect(b.err()).toContain('unhandled error');
    expect(b.out()).toContain('only errors are printed');

    // the default level prints the JSON "listening" line itself, so no extra line
    const c = io({ startServer });
    expect(await runCli(['serve'], c.value)).toBe(0);
    expect(c.err()).toContain('request received');
    expect(startServer.mock.calls[2]?.[0].onListening).toBeUndefined();
  });

  it('serve without a server wired in exits 1 with a clear message', async () => {
    const a = io();
    expect(await runCli(['serve'], a.value)).toBe(1);
    expect(a.err()).toContain('startServer missing');
  });

  it('serve exits 1 when the server fails, logging the error', async () => {
    const a = io({ startServer: async () => Promise.reject(new Error('EADDRINUSE')) });
    expect(await runCli(['serve'], a.value)).toBe(1);
    expect(a.err()).toContain('EADDRINUSE');
  });

  it('codex-config omits the key when it comes from the environment', async () => {
    const env = { AGY_RELAY_HOME: path.join(tmp, 'state'), AGY_RELAY_KEY: '0123456789abcdef0123' };
    const a = io({ env });
    expect(await runCli(['codex-config', '--model', 'agy-pro'], a.value)).toBe(0);
    expect(a.out()).toContain('model = "agy-pro"');
    expect(a.out()).not.toContain('0123456789abcdef0123');
  });
});
