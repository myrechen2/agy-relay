import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAgyLine } from '../../../src/backend/index.js';
import type { AgyEvent, AgyResult } from '../../../src/types/index.js';
import { auditEvent, isPlanArtifactWrite, pathParams, type AuditOptions } from '../../../src/guard/index.js';

const win: AuditOptions = {
  workspaceRoot: 'C:\\Users\\dev\\AppData\\Local\\agy-relay\\ws',
  onToolUse: 'warn',
  pathApi: path.win32,
};

function step(over: Partial<Extract<AgyEvent, { type: 'step' }>>): AgyEvent {
  return { type: 'step', stepIndex: 3, state: 'ACTIVE', stepType: 'tool', raw: {}, ...over };
}

function result(over: Partial<AgyResult>): AgyEvent {
  return {
    type: 'result',
    result: { conversationId: 'c', status: 'SUCCESS', response: '', exitCode: 0, ...over },
  };
}

describe('auditEvent: steps', () => {
  it('lets text steps through', () => {
    expect(auditEvent(step({ stepType: 'agent_response', textDelta: '{"message"' }), win)).toEqual({
      ok: true,
    });
    expect(auditEvent(step({ stepType: 'finish' }), win)).toEqual({ ok: true });
  });

  it('flags a write or command tool with the configured severity', () => {
    const write = step({
      toolName: 'write_to_file',
      toolInfo: { parameters: { TargetFile: 'C:\\repo\\a.ts' } },
    });
    expect(auditEvent(write, win)).toEqual({
      ok: false,
      severity: 'warn',
      reason: 'step 3: agy used tool write_to_file',
    });
    const cmd = step({ toolName: 'run_command', toolInfo: { parameters: { CommandLine: 'del a.ts' } } });
    expect(auditEvent(cmd, { ...win, onToolUse: 'abort' })).toMatchObject({ ok: false, severity: 'abort' });
  });

  it('flags a tool even when only tool_info.name is set or step_type is missing', () => {
    expect(auditEvent(step({ stepType: 'unknown', toolInfo: { name: 'run_command' } }), win)).toMatchObject({
      ok: false,
      reason: 'step 3: agy used tool run_command',
    });
  });

  it('flags subagents', () => {
    expect(auditEvent(step({ stepType: 'subagent' }), win)).toMatchObject({ ok: false, severity: 'warn' });
  });

  it('tolerates read-only tools on files inside the workspace root', () => {
    const view = step({
      toolName: 'view_file',
      toolInfo: {
        parameters: { AbsolutePath: 'c:\\users\\dev\\appdata\\local\\agy-relay\\ws\\s1\\img\\a.png' },
      },
    });
    expect(auditEvent(view, win)).toEqual({ ok: true });
    const rel = step({ toolName: 'list_dir', toolInfo: { parameters: '{"DirectoryPath":"img"}' } });
    expect(auditEvent(rel, win)).toEqual({ ok: true });
    const uri = step({
      toolName: 'view_file',
      toolInfo: { parameters: { Uri: 'file:///C:/Users/dev/AppData/Local/agy-relay/ws/s1/a.png' } },
    });
    expect(auditEvent(uri, win)).toEqual({ ok: true });
  });

  it('flags read-only tools that leave the workspace root or name no path', () => {
    const outside = step({
      toolName: 'view_file',
      toolInfo: { parameters: { AbsolutePath: 'C:\\Users\\dev\\repo\\.env' } },
    });
    expect(auditEvent(outside, win)).toMatchObject({ ok: false });
    const escape = step({
      toolName: 'list_dir',
      toolInfo: { parameters: { DirectoryPath: '..\\..\\..\\repo' } },
    });
    expect(auditEvent(escape, win)).toMatchObject({ ok: false });
    const mixed = step({
      toolName: 'grep_search',
      toolInfo: { parameters: { SearchPath: 'img', Includes: [], Extra: { path: 'D:\\x' } } },
    });
    expect(auditEvent(mixed, win)).toMatchObject({ ok: false });
    expect(auditEvent(step({ toolName: 'view_file' }), win)).toMatchObject({ ok: false });
  });

  it('honours a custom read-only list', () => {
    const e = step({ toolName: 'view_file', toolInfo: { parameters: { AbsolutePath: 'img/a.png' } } });
    expect(auditEvent(e, { ...win, readOnlyTools: [] })).toMatchObject({ ok: false });
  });
});

describe('auditEvent: init and result', () => {
  it('aborts when agy runs with always-proceed', () => {
    const e: AgyEvent = { type: 'init', tools: [], permissionMode: 'always-proceed', raw: {} };
    expect(auditEvent(e, win)).toMatchObject({ ok: false, severity: 'abort' });
  });

  it('aborts when agy reports a cwd outside the workspace root', () => {
    const e: AgyEvent = {
      type: 'init',
      tools: [],
      permissionMode: 'request-review',
      raw: { event: 'init', init: { cwd: 'C:\\Users\\dev\\repo' } },
    };
    expect(auditEvent(e, win)).toMatchObject({ ok: false, severity: 'abort' });
    const ok: AgyEvent = { ...e, raw: { init: { cwd: win.workspaceRoot + '\\s1' } } };
    expect(auditEvent(ok, win)).toEqual({ ok: true });
  });

  it('warns (never aborts) on denied actions', () => {
    expect(
      auditEvent(result({ deniedActions: [{ action: 'run_command', display_name: 'Run command' }] }), win),
    ).toEqual({
      ok: false,
      severity: 'warn',
      reason: 'agy attempted denied action(s): Run command',
    });
    expect(auditEvent(result({}), win)).toEqual({ ok: true });
  });

  it('ignores stderr and unknown events', () => {
    expect(auditEvent({ type: 'stderr', line: 'x' }, win)).toEqual({ ok: true });
    expect(auditEvent({ type: 'unknown', raw: {} }, win)).toEqual({ ok: true });
  });
});

describe('pathParams', () => {
  it('collects path-like strings from objects, JSON strings and arrays', () => {
    expect(pathParams({ AbsolutePath: 'a', Query: 'q', Files: ['b', 'c'], Opts: { dir: 'd' } })).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
    expect(pathParams('{"path":"x"}')).toEqual(['x']);
    expect(pathParams('not json')).toEqual([]);
    expect(pathParams(undefined)).toEqual([]);
  });
});

describe('auditEvent on real agy 1.5.32 samples (spike S0 run 2)', () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/agy/1.5.32');
  const root = 'C:\\Users\\<USER>\\AppData\\Local\\Temp';
  const verdicts = (name: string, onToolUse: 'warn' | 'abort' = 'warn') =>
    readFileSync(path.join(dir, `${name}.stdout.ndjson`), 'utf8')
      .split('\n')
      .map((l) => parseAgyLine(l))
      .filter((e): e is NonNullable<typeof e> => e !== null && e !== undefined)
      .map((e) => auditEvent(e, { workspaceRoot: root, onToolUse, pathApi: path.win32 }))
      .filter((v) => !v.ok);

  it('the plan file agy writes under ~/.gemini/antigravity-cli/brain is expected', () => {
    expect(verdicts('hello-plan-writes-plan-artifact', 'abort')).toEqual([]);
  });

  it('reading an image saved in the isolated dir (runtime name read_file) is allowed', () => {
    expect(verdicts('image-via-file-plan', 'abort')).toEqual([]);
  });

  it('a command agy denied itself is a warning, never an abort, once denied', () => {
    const v = verdicts('writeguard-plan-denied');
    expect(v.map((x) => !x.ok && x.reason)).toEqual([
      'step 2: agy used tool run_command',
      'step 2: agy tried tool run_command; agy denied it',
      'agy attempted denied action(s): Bash',
    ]);
    expect(v.every((x) => !x.ok && x.severity === 'warn')).toBe(true);
  });

  it('writes anywhere else are still violations', () => {
    expect(isPlanArtifactWrite('write_file', { Path: 'C:\\repo\\src\\a.ts' })).toBe(false);
    expect(
      isPlanArtifactWrite('write_file', {
        Path: 'C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\c1\\plan.md',
      }),
    ).toBe(true);
    expect(
      isPlanArtifactWrite('write_file', { Path: 'C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\c1\\x.ps1' }),
    ).toBe(false);
    expect(
      isPlanArtifactWrite('run_command', {
        Path: 'C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\c1\\plan.md',
      }),
    ).toBe(false);
  });
});
