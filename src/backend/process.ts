/** Child-process helpers: spawn without a shell (Windows-safe) and kill a whole process tree. */
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { RelayError } from '../types/index.js';

export const IS_WINDOWS = process.platform === 'win32';

export interface SpawnSpec {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Spawns with `shell: false`. On Windows a `.cmd`/`.bat` file cannot be spawned directly (Node refuses since
 * the CVE-2024-27980 fix), so it goes through `cmd.exe /d /s /c` with every argument quoted; arguments that
 * cmd.exe would still interpret (`"`, `%`, line breaks) are refused instead of escaped.
 */
export function spawnNoShell(spec: SpawnSpec): ChildProcess {
  const base: SpawnOptions = {
    cwd: spec.cwd,
    env: spec.env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    // POSIX: own process group, so killTree can signal agy and everything it started.
    detached: !IS_WINDOWS,
  };
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(spec.file)) {
    const parts = [spec.file, ...spec.args];
    for (const p of parts) {
      if (/["%\r\n]/.test(p)) {
        throw new RelayError('internal', `cannot pass ${JSON.stringify(p)} through a .cmd wrapper safely`);
      }
    }
    const line = `"${parts.map((p) => `"${p}"`).join(' ')}"`;
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      ...base,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(spec.file, spec.args, base);
}

/** Resolves once the process has started, rejects with RelayError('agy_failed') if it could not start. */
export function waitForSpawn(child: ChildProcess, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.off('error', onError);
      resolve();
    };
    const onError = (err: NodeJS.ErrnoException) => {
      child.off('spawn', onSpawn);
      const hint = err.code === 'ENOENT' ? ' (is agy installed and is agy.path correct?)' : '';
      reject(
        new RelayError('agy_failed', `could not start ${file}: ${err.message}${hint}`, { code: err.code }),
      );
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

export const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/**
 * Kills the process and its descendants. Windows: `taskkill /T /F`. POSIX: SIGTERM to the process group, then
 * SIGKILL to the group after `graceMs` (descendants may outlive the leader, so the group is signalled anyway).
 */
export async function killTree(child: ChildProcess, graceMs = 2_000): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (IS_WINDOWS) {
    if (hasExited(child)) return;
    await new Promise<void>((resolve) => {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      k.once('exit', () => resolve());
      k.once('error', () => resolve());
    });
    if (!hasExited(child)) child.kill('SIGKILL');
    return;
  }
  const exited = hasExited(child)
    ? Promise.resolve(true)
    : new Promise<boolean>((resolve) => child.once('exit', () => resolve(true)));
  signalGroup(pid, 'SIGTERM', child);
  const leaderGone = await Promise.race([exited, delay(graceMs).then(() => false)]);
  // Descendants may outlive the leader: after a short pause, SIGKILL whatever is left in the group.
  if (leaderGone) await delay(50);
  signalGroup(pid, 'SIGKILL', child);
}

function signalGroup(pid: number, signal: NodeJS.Signals, child: ChildProcess): void {
  try {
    process.kill(-pid, signal);
  } catch {
    if (!hasExited(child)) child.kill(signal);
  }
}
