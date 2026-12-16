import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export interface PlatformEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
}

export function currentPlatformEnv(): PlatformEnv {
  return { platform: process.platform, env: process.env, homedir: os.homedir() };
}

/**
 * Default root for isolated agy working dirs (design §6.6):
 * %LOCALAPPDATA%\agy-relay\ws on Windows, $XDG_CACHE_HOME/agy-relay/ws or ~/.cache/agy-relay/ws elsewhere.
 */
export function defaultWorkspaceRoot(p: PlatformEnv = currentPlatformEnv()): string {
  if (p.platform === 'win32') {
    const base = p.env.LOCALAPPDATA || path.win32.join(p.homedir, 'AppData', 'Local');
    return path.win32.join(base, 'agy-relay', 'ws');
  }
  const base = p.env.XDG_CACHE_HOME || path.posix.join(p.homedir, '.cache');
  return path.posix.join(base, 'agy-relay', 'ws');
}

const MAX_DIR_NAME = 48;

/**
 * Maps a session key (a Codex UUID, a header value or anything a client sent) to a directory name that
 * is plain ASCII, has no spaces or path separators and cannot be `.` or `..`. Keys that had to be
 * changed get a hash suffix so two different keys never share a directory.
 */
export function sessionDirName(sessionKey: string): string {
  const cleaned = sessionKey.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  if (cleaned === sessionKey && cleaned.length > 0 && cleaned.length <= MAX_DIR_NAME) return cleaned;
  const hash = createHash('sha256').update(sessionKey).digest('hex').slice(0, 12);
  const head = cleaned.slice(0, MAX_DIR_NAME - hash.length - 1);
  return head ? `${head}-${hash}` : `s-${hash}`;
}

/** true if `child` is `parent` itself (when allowEqual) or lies below it. Case-insensitive on Windows. */
export function isInside(
  parent: string,
  child: string,
  opts: { allowEqual?: boolean; pathApi?: path.PlatformPath } = {},
): boolean {
  const api = opts.pathApi ?? path;
  const fold = (s: string) => (api === path.win32 ? s.toLowerCase() : s);
  const rel = api.relative(fold(api.resolve(parent)), fold(api.resolve(child)));
  if (rel === '') return opts.allowEqual ?? false;
  return !rel.startsWith('..') && !api.isAbsolute(rel);
}

/** Characters that early agy versions may mishandle in a cwd (design §6.10). */
export function pathWarnings(p: string): string[] {
  const out: string[] = [];
  if (/\s/.test(p)) out.push('contains whitespace');
  if (/[^\x20-\x7e]/.test(p)) out.push('contains non-ASCII characters');
  return out;
}
