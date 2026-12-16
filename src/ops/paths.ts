import os from 'node:os';
import path from 'node:path';

export interface HostEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
}

export function currentHostEnv(): HostEnv {
  return { platform: process.platform, env: process.env, homedir: os.homedir() };
}

/**
 * Where the relay keeps its own state (generated key, optional global config):
 * $AGY_RELAY_HOME, else %LOCALAPPDATA%\agy-relay on Windows, $XDG_CONFIG_HOME/agy-relay or
 * ~/.config/agy-relay elsewhere. Never anything under ~/.gemini.
 */
export function defaultStateDir(h: HostEnv = currentHostEnv()): string {
  if (h.env.AGY_RELAY_HOME) return h.env.AGY_RELAY_HOME;
  if (h.platform === 'win32') {
    const base = h.env.LOCALAPPDATA || path.win32.join(h.homedir, 'AppData', 'Local');
    return path.win32.join(base, 'agy-relay');
  }
  const base = h.env.XDG_CONFIG_HOME || path.posix.join(h.homedir, '.config');
  return path.posix.join(base, 'agy-relay');
}
