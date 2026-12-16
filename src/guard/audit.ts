import path from 'node:path';
import type { AgyEvent, GuardVerdict } from '../types/index.js';
import { isInside } from './paths.js';

/**
 * agy tools that only read. They are tolerated when every path they touch lies inside the workspace
 * root, e.g. viewing an image the relay saved for agy (design §6.8). Names follow agy's tool list
 * (ADR-003); confirm with the spike `init.tools` output (T12).
 */
export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = [
  'view_file',
  'view_image',
  'list_dir',
  'find_by_name',
  'grep_search',
];

export interface AuditOptions {
  workspaceRoot: string;
  /** Severity for a tool or subagent step that is not tolerated. */
  onToolUse: 'warn' | 'abort';
  readOnlyTools?: readonly string[];
  pathApi?: path.PlatformPath;
}

const OK: GuardVerdict = { ok: true };
const PATH_KEY = /path|file|dir|uri|cwd/i;

function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === 'string') {
    try {
      return asRecord(JSON.parse(v));
    } catch {
      return undefined;
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** String values of path-like parameters, searched one level into nested objects and arrays. */
export function pathParams(parameters: unknown): string[] {
  const rec = asRecord(parameters);
  if (!rec) return [];
  const out: string[] = [];
  const visit = (key: string, v: unknown, depth: number) => {
    if (typeof v === 'string') {
      if (PATH_KEY.test(key)) out.push(v);
    } else if (Array.isArray(v)) {
      for (const item of v) visit(key, item, depth);
    } else if (depth < 2 && v && typeof v === 'object') {
      for (const [k, inner] of Object.entries(v)) visit(k, inner, depth + 1);
    }
  };
  for (const [k, v] of Object.entries(rec)) visit(k, v, 0);
  return out;
}

function toFsPath(p: string): string {
  return p.startsWith('file://')
    ? decodeURIComponent(p.slice('file://'.length).replace(/^\/([A-Za-z]:)/, '$1'))
    : p;
}

function readInsideRoot(params: unknown, opts: AuditOptions): boolean {
  const api = opts.pathApi ?? path;
  const paths = pathParams(params);
  if (paths.length === 0) return false;
  return paths.every((p) => {
    const fsPath = toFsPath(p);
    // Relative paths are relative to agy's cwd, which is a session dir directly below the root.
    const abs = api.isAbsolute(fsPath) ? fsPath : api.join(opts.workspaceRoot, '_session', fsPath);
    return isInside(opts.workspaceRoot, abs, { allowEqual: true, pathApi: api });
  });
}

function rawCwd(raw: unknown): string | undefined {
  const rec = asRecord(raw);
  const init = asRecord(rec?.init);
  const cwd = init?.cwd ?? rec?.cwd;
  return typeof cwd === 'string' ? cwd : undefined;
}

/**
 * Judges one agy event (design §6.6 layer 7). Stateless: a tool step reported as ACTIVE and then DONE
 * yields two verdicts; `reason` names the step index so callers can de-duplicate.
 */
export function auditEvent(e: AgyEvent, opts: AuditOptions): GuardVerdict {
  const api = opts.pathApi ?? path;
  switch (e.type) {
    case 'init': {
      if (e.permissionMode === 'always-proceed') {
        return { ok: false, severity: 'abort', reason: 'agy started with permission_mode always-proceed' };
      }
      const cwd = rawCwd(e.raw);
      if (cwd && !isInside(opts.workspaceRoot, cwd, { pathApi: api })) {
        return { ok: false, severity: 'abort', reason: `agy cwd ${cwd} is outside the workspace root` };
      }
      return OK;
    }
    case 'step': {
      if (e.stepType === 'subagent') {
        return { ok: false, severity: opts.onToolUse, reason: `step ${e.stepIndex}: agy started a subagent` };
      }
      const tool = e.toolName ?? e.toolInfo?.name;
      if (e.stepType !== 'tool' && !tool) return OK;
      const name = tool ?? 'unknown';
      const readOnly = opts.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS;
      if (readOnly.includes(name) && readInsideRoot(e.toolInfo?.parameters, opts)) return OK;
      return { ok: false, severity: opts.onToolUse, reason: `step ${e.stepIndex}: agy used tool ${name}` };
    }
    case 'result': {
      const denied = e.result.deniedActions ?? [];
      if (denied.length === 0) return OK;
      const names = denied.map((d) => d.display_name ?? d.action).join(', ');
      // Denied means agy's own permission layer already blocked it: worth a log line, not a kill.
      return { ok: false, severity: 'warn', reason: `agy attempted denied action(s): ${names}` };
    }
    default:
      return OK;
  }
}
