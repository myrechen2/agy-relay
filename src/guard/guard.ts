import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgyEvent, AgyRunSpec, Guard, GuardVerdict, Isolation, RelayConfig } from '../types/index.js';
import { RelayError } from '../types/index.js';
import { auditEvent } from './audit.js';
import { defaultWorkspaceRoot, isInside, pathWarnings, sessionDirName } from './paths.js';
import { buildSettings } from './settings.js';

/** Written into every isolated dir; cleanup only ever deletes dirs that carry it. */
export const MARKER_FILE = '.agy-relay-workspace';
export const SETTINGS_FILE = 'relay-settings.json';

/** Files agy loads as rules or project instructions from ancestor directories (research notes §2.1). */
const RULE_FILES = ['AGENTS.md', 'GEMINI.md', '.gemini', '.agents', '.antigravity'];

export interface GuardLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
}

export interface GuardOptions {
  /** Overrides config.workspaceRoot and the platform default. */
  workspaceRoot?: string;
  readOnlyTools?: readonly string[];
  /** Extra --settings keys; only keys in KNOWN_SETTINGS_KEYS are accepted. */
  extraSettings?: Record<string, unknown>;
  /**
   * Pass the settings file to agy with --settings. Off by default until the spike confirms the keys
   * (docs/02 §6.6 layer 4: "MVP 默认不传"); the file is still written so it can be inspected.
   */
  passSettings?: boolean;
  logger?: GuardLogger;
}

export interface WorkspaceGuard extends Guard {
  readonly workspaceRoot: string;
  /** The guard-owned fields of an AgyRunSpec for this isolation. */
  runSpecFor(isolation: Isolation): Pick<AgyRunSpec, 'cwd' | 'mode' | 'sandbox' | 'settingsPath'>;
  /** Deletes relay-made session dirs not touched for `maxAgeMs` (leftovers of crashes). */
  sweepStale(maxAgeMs: number, now?: number): Promise<string[]>;
}

/** Nearest ancestor (or the dir itself) that is a git repository or carries agy rule files. */
function findAncestorHazards(dir: string): { repo?: string; rules: string[] } {
  const rules: string[] = [];
  let repo: string | undefined;
  let cur = path.resolve(dir);
  for (;;) {
    if (!repo && existsSync(path.join(cur, '.git'))) repo = cur;
    for (const f of RULE_FILES) {
      const p = path.join(cur, f);
      if (existsSync(p)) rules.push(p);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return repo ? { repo, rules } : { rules };
}

async function removeDir(dir: string): Promise<void> {
  // Windows may hold a handle briefly after agy's process tree is killed (linear backoff, about 5.5 s in total).
  // A dir left behind is removed by sweepStale() on a later start.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export function createGuard(config: RelayConfig, opts: GuardOptions = {}): WorkspaceGuard {
  const workspaceRoot = path.resolve(opts.workspaceRoot ?? config.workspaceRoot ?? defaultWorkspaceRoot());
  const settingsJson = JSON.stringify(buildSettings(config.agy.mode, opts.extraSettings), null, 2) + '\n';
  const refs = new Map<string, number>();
  /** Removals in flight; prepare() of the same session waits for them so it never writes into a dir being deleted. */
  const removing = new Map<string, Promise<void>>();
  let rootChecked = false;

  async function checkRoot(): Promise<void> {
    if (rootChecked) return;
    await mkdir(workspaceRoot, { recursive: true });
    const hazards = findAncestorHazards(workspaceRoot);
    if (hazards.repo) {
      // agy would see the repo's files and rules from an ancestor: no isolation at all.
      throw new RelayError(
        'internal',
        `workspace root ${workspaceRoot} is inside the git repository ${hazards.repo}; set workspaceRoot to a directory outside any repository`,
      );
    }
    const warnings = pathWarnings(workspaceRoot);
    if (hazards.rules.length > 0 || warnings.length > 0) {
      opts.logger?.warn('guard: workspace root may weaken isolation', {
        workspaceRoot,
        ruleFiles: hazards.rules,
        pathWarnings: warnings,
      });
    }
    rootChecked = true;
  }

  async function prepare(sessionKey: string): Promise<Isolation> {
    await checkRoot();
    const cwd = path.join(workspaceRoot, sessionDirName(sessionKey));
    if (!isInside(workspaceRoot, cwd)) {
      throw new RelayError('internal', `guard: session dir escaped the workspace root: ${cwd}`);
    }
    refs.set(cwd, (refs.get(cwd) ?? 0) + 1);
    try {
      await removing.get(cwd);
      await mkdir(cwd, { recursive: true });
      await writeFile(path.join(cwd, MARKER_FILE), `${sessionKey}\n`);
      const settingsPath = path.join(cwd, SETTINGS_FILE);
      await writeFile(settingsPath, settingsJson);
      let disposed = false;
      return {
        cwd,
        settingsPath,
        async dispose() {
          if (disposed) return;
          disposed = true;
          const left = (refs.get(cwd) ?? 1) - 1;
          if (left > 0) {
            refs.set(cwd, left);
            return;
          }
          refs.delete(cwd);
          const removal = removeDir(cwd).finally(() => {
            if (removing.get(cwd) === removal) removing.delete(cwd);
          });
          removing.set(cwd, removal);
          await removal;
        },
      };
    } catch (err) {
      const left = (refs.get(cwd) ?? 1) - 1;
      if (left > 0) refs.set(cwd, left);
      else refs.delete(cwd);
      throw err;
    }
  }

  function audit(e: AgyEvent): GuardVerdict {
    return auditEvent(e, {
      workspaceRoot,
      onToolUse: config.guard.onToolUse,
      ...(opts.readOnlyTools ? { readOnlyTools: opts.readOnlyTools } : {}),
    });
  }

  function runSpecFor(isolation: Isolation) {
    return {
      cwd: isolation.cwd,
      mode: config.agy.mode,
      sandbox: config.agy.sandbox,
      ...(opts.passSettings ? { settingsPath: isolation.settingsPath } : {}),
    };
  }

  async function sweepStale(maxAgeMs: number, now = Date.now()): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(workspaceRoot);
    } catch {
      return [];
    }
    const removed: string[] = [];
    for (const name of entries) {
      const dir = path.join(workspaceRoot, name);
      if (refs.has(dir)) continue;
      try {
        const marker = await stat(path.join(dir, MARKER_FILE));
        if (now - marker.mtimeMs < maxAgeMs) continue;
      } catch {
        continue; // not ours, leave it alone
      }
      await removeDir(dir);
      removed.push(dir);
    }
    return removed;
  }

  return { workspaceRoot, prepare, audit, runSpecFor, sweepStale };
}
