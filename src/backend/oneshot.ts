/**
 * OneShotBackend (T6, ADR-001): one agy process per request.
 *
 *   agy --input-format stream-json --output-format stream-json --mode plan --model <m> ...
 *   stdin: {"event":"user","message":{"content":"<prompt>"}}\n, then stdin is closed
 *
 * run() resolves with the last `result` event, or with a synthetic ERROR result when agy exits without one
 * (for example "not logged in", which only prints to stderr). It rejects only when the run itself could not
 * complete: agy could not be started (RelayError agy_failed), it ran past timeoutMs (RelayError agy_timeout),
 * spec.signal was aborted (the signal's reason, or an AbortError), or onEvent threw (that error). In every
 * rejecting case the whole agy process tree has been killed first. Classifying ERROR results (quota, login,
 * unknown model) is the contract module's job, not this one.
 */
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { RelayError } from '../types/index.js';
import type { AgyBackend, AgyEvent, AgyResult, AgyRunSpec } from '../types/index.js';
import { assertSafeArgs, buildRunArgs, stdinLineFor } from './args.js';
import { parseAgyLine } from './events.js';
import { DEFAULT_MAX_LINE_CHARS, LineSplitter } from './ndjson.js';
import type { SplitItem } from './ndjson.js';
import { killTree, spawnNoShell, waitForSpawn } from './process.js';

export interface OneShotBackendOptions {
  /** agy executable: a path, or a name looked up on PATH (`agy` finds agy.exe on Windows). */
  agyPath: string;
  /** Arguments placed before agy's own; tests use [fake-agy.mjs] with agyPath = node. */
  prefixArgs?: string[];
  /** config.agy.extraArgs. May not contain forbidden flags or flags the run spec controls. */
  extraArgs?: string[];
  /** Added to process.env for every agy process. */
  env?: Record<string, string>;
  /** Working directory for `agy models` / `agy usage`. Default: <tmpdir>/agy-relay-util. Never the user's repo. */
  utilityCwd?: string;
  /** Timeout for `agy models` / `agy usage`. Default 60 s. */
  utilityTimeoutMs?: number;
  /** How long agy may keep running after printing its result before it is killed. Default 5 s. */
  postResultGraceMs?: number;
  /** POSIX: time between SIGTERM and SIGKILL when killing. Default 2 s. */
  killGraceMs?: number;
  /** Longest accepted stdout line. Default 10 M characters. */
  maxLineChars?: number;
  /** How much of stderr is kept for error messages. Default 4096 characters. */
  stderrTailChars?: number;
  /**
   * Extra check of the final agy argv (without prefixArgs) right before every spawn; throw to refuse.
   * The composition root passes the guard's assertSafeAgyArgs, so the guard has the last word on flags.
   */
  checkArgs?: (args: readonly string[]) => void;
}

type StopReason = 'timeout' | 'abort' | 'callback' | 'linger' | 'auth';

/**
 * agy's interactive login prompt on stderr (spike S0 run 1, agy 1.5.32): it opens a browser and waits 60 s for a
 * code on stdin, which in headless use never comes. Seeing it means "not signed in": stop at once.
 */
export const AUTH_PROMPT =
  /Authentication required|accounts\.google\.com\/o\/oauth2|paste the authorization code/i;

export const AUTH_REQUIRED_MESSAGE =
  'authentication required: agy is not signed in and asked for a browser login';

export class OneShotBackend implements AgyBackend {
  private readonly opts: Required<Omit<OneShotBackendOptions, 'utilityCwd' | 'checkArgs'>> &
    Pick<OneShotBackendOptions, 'utilityCwd' | 'checkArgs'>;

  constructor(options: OneShotBackendOptions) {
    this.opts = {
      prefixArgs: [],
      extraArgs: [],
      env: {},
      utilityTimeoutMs: 60_000,
      postResultGraceMs: 5_000,
      killGraceMs: 2_000,
      maxLineChars: DEFAULT_MAX_LINE_CHARS,
      stderrTailChars: 4_096,
      ...options,
    };
    assertSafeArgs(this.opts.extraArgs);
  }

  async run(spec: AgyRunSpec, onEvent: (e: AgyEvent) => void): Promise<AgyResult> {
    if (spec.signal.aborted) throw abortReason(spec.signal);
    const args = buildRunArgs(spec, this.opts.extraArgs);
    this.opts.checkArgs?.(args);
    const child = this.spawn(args, spec.cwd);
    const closed = whenClosed(child);
    await waitForSpawn(child, this.opts.agyPath);

    let stopReason: StopReason | null = null;
    let callbackError: unknown;
    let lastResult: AgyResult | undefined;
    let initConversationId: string | undefined;
    const stderr = new TailBuffer(this.opts.stderrTailChars);
    let killing: Promise<void> | undefined;
    let lingerTimer: NodeJS.Timeout | undefined;

    const stop = (reason: StopReason) => {
      if (stopReason === null) stopReason = reason;
      killing ??= killTree(child, this.opts.killGraceMs);
    };

    const emit = (e: AgyEvent) => {
      if (stopReason === 'callback') return;
      try {
        onEvent(e);
      } catch (err) {
        callbackError = err;
        stop('callback');
      }
    };

    const handleStdout = (items: SplitItem[]) => {
      for (const item of items) {
        if (typeof item !== 'string') {
          emit({ type: 'unknown', raw: { error: 'line_too_long', chars: item.overflowChars } });
          continue;
        }
        const ev = parseAgyLine(item);
        if (!ev) continue;
        if (ev.type === 'init' && ev.conversationId) initConversationId = ev.conversationId;
        if (ev.type === 'result') {
          if (!ev.result.conversationId && initConversationId) ev.result.conversationId = initConversationId;
          lastResult = ev.result;
          lingerTimer ??= setTimeout(() => stop('linger'), this.opts.postResultGraceMs);
        }
        emit(ev);
      }
    };

    const out = new LineSplitter(this.opts.maxLineChars);
    const err = new LineSplitter(this.opts.maxLineChars);
    child.stdout!.on('data', (c: Buffer) => handleStdout(out.push(c)));
    child.stderr!.on('data', (c: Buffer) => {
      stderr.append(c.toString('utf8'));
      for (const line of err.push(c)) {
        if (typeof line !== 'string') continue;
        if (AUTH_PROMPT.test(line) && !lastResult) stop('auth');
        emit({ type: 'stderr', line });
      }
    });

    const timer = setTimeout(() => stop('timeout'), spec.timeoutMs);
    const onAbort = () => stop('abort');
    spec.signal.addEventListener('abort', onAbort, { once: true });

    // agy may exit before reading stdin (bad flags, not logged in): ignore EPIPE, the exit code tells the story.
    child.stdin!.on('error', () => {});
    child.stdin!.end(stdinLineFor(spec.prompt), 'utf8');

    let exitCode: number | null;
    try {
      exitCode = await closed;
    } finally {
      clearTimeout(timer);
      if (lingerTimer) clearTimeout(lingerTimer);
      spec.signal.removeEventListener('abort', onAbort);
    }
    if (killing) await killing;
    handleStdout(out.end());
    for (const line of err.end()) if (typeof line === 'string') emit({ type: 'stderr', line });

    const stderrTail = stderr.toString();
    switch (stopReason as StopReason | null) {
      case 'callback':
        throw callbackError;
      case 'abort':
        throw abortReason(spec.signal);
      case 'timeout':
        throw new RelayError('agy_timeout', `agy did not finish within ${spec.timeoutMs} ms`, { stderrTail });
      case 'auth': {
        // An ERROR result like agy's own after its 60 s wait, minus the wait; the contract maps it to auth_required.
        const res: AgyResult = {
          conversationId: initConversationId ?? '',
          status: 'ERROR',
          response: '',
          error: AUTH_REQUIRED_MESSAGE,
          exitCode,
          synthetic: true,
        };
        if (stderrTail) res.stderrTail = stderrTail;
        return res;
      }
      default:
        break;
    }
    if (lastResult) {
      const res: AgyResult = { ...lastResult, exitCode };
      if (stderrTail) res.stderrTail = stderrTail;
      return res;
    }
    const res: AgyResult = {
      conversationId: initConversationId ?? '',
      status: 'ERROR',
      response: '',
      error: lastLine(stderrTail) ?? `agy exited with code ${String(exitCode)} without a result`,
      exitCode,
      synthetic: true,
    };
    if (stderrTail) res.stderrTail = stderrTail;
    return res;
  }

  /** `agy models`: one model name per line (format not documented; parsed leniently, see parseModelList). */
  async listModels(): Promise<string[]> {
    const { stdout } = await this.utility(['models']);
    return parseModelList(stdout);
  }

  /**
   * `agy usage` (the CLI's own subcommand; used instead of `agy -p "/usage"` because the relay never passes
   * -p). Returns parsed JSON when the output is JSON, otherwise `{ text }`.
   */
  async usage(): Promise<unknown> {
    const { stdout } = await this.utility(['usage']);
    const text = stdout.trim();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { text };
    }
  }

  /**
   * `agy login --status` (agy 1.5.x): exit 0 = signed in, 1 = not signed in; never opens a browser. Used as a
   * start-up health check. Resolves undefined when the answer is unclear (old agy, timeout, other exit codes).
   */
  async loginStatus(): Promise<boolean | undefined> {
    try {
      await this.utility(['login', '--status']);
      return true;
    } catch (err) {
      if (err instanceof RelayError) {
        if (err.code === 'auth_required') return false;
        const code = (err.detail as { exitCode?: unknown } | undefined)?.exitCode;
        if (err.code === 'agy_failed' && code === 1) return false;
      }
      return undefined;
    }
  }

  private spawn(args: string[], cwd: string): ChildProcess {
    return spawnNoShell({
      file: this.opts.agyPath,
      args: [...this.opts.prefixArgs, ...args],
      cwd,
      env: { ...process.env, ...this.opts.env },
    });
  }

  private async utility(args: string[]): Promise<{ stdout: string; stderr: string }> {
    assertSafeArgs(args);
    this.opts.checkArgs?.(args);
    const cwd = this.opts.utilityCwd ?? path.join(os.tmpdir(), 'agy-relay-util');
    mkdirSync(cwd, { recursive: true });
    const child = this.spawn(args, cwd);
    const closed = whenClosed(child);
    await waitForSpawn(child, this.opts.agyPath);
    let stdout = '';
    const stderr = new TailBuffer(this.opts.stderrTailChars);
    child.stdout!.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    let authPrompt = false;
    child.stderr!.setEncoding('utf8').on('data', (s: string) => {
      stderr.append(s);
      if (!authPrompt && AUTH_PROMPT.test(s)) {
        authPrompt = true;
        void killTree(child, this.opts.killGraceMs);
      }
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killTree(child, this.opts.killGraceMs);
    }, this.opts.utilityTimeoutMs);
    const code = await closed.finally(() => clearTimeout(timer));
    if (authPrompt) throw new RelayError('auth_required', AUTH_REQUIRED_MESSAGE, { exitCode: code });
    if (timedOut) {
      throw new RelayError(
        'agy_timeout',
        `agy ${args[0]} did not finish within ${this.opts.utilityTimeoutMs} ms`,
      );
    }
    if (code !== 0) {
      const tail = stderr.toString().trim();
      throw new RelayError('agy_failed', `agy ${args[0]} failed with exit code ${String(code)}: ${tail}`, {
        exitCode: code,
        stderrTail: tail,
      });
    }
    return { stdout, stderr: stderr.toString() };
  }
}

/**
 * Lenient parser for `agy models`. Accepts a JSON array (of names or {name|id}) or plain text, where each
 * non-header line contributes its first token after any bullet, e.g. "* gemini-3.1-pro (default)".
 */
export function parseModelList(stdout: string): string[] {
  const text = stdout.trim();
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' &&
            parsed !== null &&
            Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : [];
      return unique(
        list
          .map((m) =>
            typeof m === 'string'
              ? m
              : typeof m === 'object' && m !== null
                ? String((m as { name?: unknown; id?: unknown }).name ?? (m as { id?: unknown }).id ?? '')
                : '',
          )
          .filter(Boolean),
      );
    } catch {
      // fall through to text parsing
    }
  }
  const names: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*•>]\s*/, '');
    if (line === '' || line.endsWith(':')) continue;
    const token = line.split(/\s+/)[0] ?? '';
    if (/^[A-Za-z0-9][\w.:/@-]*$/.test(token) && /[\d-]/.test(token)) names.push(token);
  }
  return unique(names);
}

const unique = (xs: string[]): string[] => [...new Set(xs)];

/**
 * Resolves with the exit code once stdout/stderr are drained. Call right after spawning so no event is missed.
 * If a descendant keeps the pipes open after agy itself exited, stops waiting after `drainMs`.
 */
function whenClosed(child: ChildProcess, drainMs = 2_000): Promise<number | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      resolve(code);
    };
    child.once('close', (code: number | null) => finish(code));
    child.once('exit', (code: number | null) => {
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code);
      }, drainMs).unref();
    });
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The agy run was aborted', 'AbortError');
}

function lastLine(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1];
}

/** Keeps only the last `max` characters appended. */
class TailBuffer {
  private text = '';
  constructor(private readonly max: number) {}
  append(s: string): void {
    this.text += s;
    if (this.text.length > this.max * 2) this.text = this.text.slice(-this.max);
  }
  toString(): string {
    return this.text.length > this.max ? this.text.slice(-this.max) : this.text;
  }
}
