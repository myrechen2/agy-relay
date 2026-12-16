import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, RelayError, type RelayConfig } from '../../../src/types/index.js';
import { createGuard, MARKER_FILE } from '../../../src/guard/index.js';

let tmp: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-guard-'));
  root = path.join(tmp, 'ws');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function config(over: Partial<RelayConfig> = {}): RelayConfig {
  return { ...DEFAULT_CONFIG, ...over };
}

describe('createGuard().prepare', () => {
  it('creates an isolated dir below the root holding only the marker and the settings file', async () => {
    const guard = createGuard(config({ workspaceRoot: root }));
    const iso = await guard.prepare('019b2c3e-7a1f-7c00-9a39-3b1b8f2d4e11');
    expect(path.dirname(iso.cwd)).toBe(path.resolve(root));
    expect(JSON.parse(readFileSync(iso.settingsPath, 'utf8'))).toEqual({ agentMode: 'plan' });
    expect(path.dirname(iso.settingsPath)).toBe(iso.cwd);
    expect(existsSync(path.join(iso.cwd, MARKER_FILE))).toBe(true);
    await iso.dispose();
    expect(existsSync(iso.cwd)).toBe(false);
  });

  it('keeps hostile session keys inside the root', async () => {
    const guard = createGuard(config(), { workspaceRoot: root });
    const iso = await guard.prepare('../../escape');
    expect(path.dirname(iso.cwd)).toBe(path.resolve(root));
    await iso.dispose();
  });

  it('keeps a shared session dir until the last user disposes it', async () => {
    const guard = createGuard(config({ workspaceRoot: root }));
    const a = await guard.prepare('s1');
    const b = await guard.prepare('s1');
    expect(a.cwd).toBe(b.cwd);
    await a.dispose();
    await a.dispose(); // idempotent: must not release b's reference
    expect(existsSync(b.cwd)).toBe(true);
    await b.dispose();
    expect(existsSync(b.cwd)).toBe(false);
  });

  it('prepare() of the same session waits for a removal in flight', async () => {
    const guard = createGuard(config({ workspaceRoot: root }));
    const a = await guard.prepare('s1');
    const disposing = a.dispose(); // not awaited: removal is in flight
    const b = await guard.prepare('s1');
    await disposing;
    expect(existsSync(b.settingsPath)).toBe(true);
    await b.dispose();
    expect(existsSync(b.cwd)).toBe(false);
  });

  it('refuses a workspace root inside a git repository', async () => {
    mkdirSync(path.join(tmp, '.git'));
    const guard = createGuard(config({ workspaceRoot: root }));
    await expect(guard.prepare('s1')).rejects.toBeInstanceOf(RelayError);
    await expect(guard.prepare('s1')).rejects.toThrow(/git repository/);
  });

  it('warns when an ancestor carries agy rule files', async () => {
    writeFileSync(path.join(tmp, 'AGENTS.md'), '# rules');
    const warn = vi.fn();
    const guard = createGuard(config({ workspaceRoot: root }), { logger: { warn } });
    const iso = await guard.prepare('s1');
    await guard.prepare('s2'); // root is checked once
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ ruleFiles: [path.join(tmp, 'AGENTS.md')] });
    await iso.dispose();
  });

  it('rejects unverified settings keys at construction', () => {
    expect(() => createGuard(config(), { workspaceRoot: root, extraSettings: { permissions: {} } })).toThrow(
      /permissions/,
    );
  });
});

describe('createGuard() helpers', () => {
  it('runSpecFor passes mode and sandbox from config; --settings only when passSettings is on', async () => {
    const guard = createGuard(config({ workspaceRoot: root }));
    const iso = await guard.prepare('s1');
    expect(guard.runSpecFor(iso)).toEqual({ cwd: iso.cwd, mode: 'plan', sandbox: true });
    await iso.dispose();
    const withSettings = createGuard(config({ workspaceRoot: root }), { passSettings: true });
    const iso2 = await withSettings.prepare('s2');
    expect(withSettings.runSpecFor(iso2)).toEqual({
      cwd: iso2.cwd,
      mode: 'plan',
      sandbox: true,
      settingsPath: iso2.settingsPath,
    });
    await iso2.dispose();
  });

  it('audit uses config.guard.onToolUse and the resolved root', () => {
    const guard = createGuard(config({ workspaceRoot: root, guard: { onToolUse: 'abort' } }));
    expect(guard.workspaceRoot).toBe(path.resolve(root));
    expect(
      guard.audit({
        type: 'step',
        stepIndex: 1,
        state: 'ACTIVE',
        stepType: 'tool',
        toolName: 'run_command',
        raw: {},
      }),
    ).toMatchObject({ ok: false, severity: 'abort' });
  });

  it('sweepStale removes only old, unused, relay-made dirs', async () => {
    const guard = createGuard(config({ workspaceRoot: root }));
    const live = await guard.prepare('live');
    const old = await guard.prepare('old');
    await old.dispose();
    // Recreate a crash leftover with an old marker.
    const leftover = path.join(path.resolve(root), 'leftover');
    mkdirSync(leftover);
    writeFileSync(path.join(leftover, MARKER_FILE), 'x');
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(path.join(leftover, MARKER_FILE), past, past);
    const foreign = path.join(path.resolve(root), 'foreign');
    mkdirSync(foreign);
    utimesSync(live.settingsPath, past, past);
    utimesSync(path.join(live.cwd, MARKER_FILE), past, past);

    const removed = await guard.sweepStale(60_000);
    expect(removed).toEqual([leftover]);
    expect(existsSync(live.cwd)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    await live.dispose();
  });

  it('sweepStale is a no-op before the root exists', async () => {
    const guard = createGuard(config({ workspaceRoot: path.join(tmp, 'missing') }));
    expect(await guard.sweepStale(0)).toEqual([]);
  });
});
