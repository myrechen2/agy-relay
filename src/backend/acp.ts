/**
 * AcpBackend (T17, experimental): one long-lived `agy acp` process speaking the Agent Client Protocol on stdio,
 * one ACP session per request. Same AgyBackend contract as OneShotBackend, so relay-core does not change.
 *
 *   initialize (once per process) -> session/new {cwd: isolated dir} -> session/set_mode plan
 *   -> session/set_config_option model / thought_level -> session/prompt -> session/update notifications
 *   -> prompt result {stopReason, usage}
 *
 * What the spike verified (agy 1.5.32, test/fixtures/agy/1.5.32/acp-hello.log.json): initialize, session/new,
 * the update kinds of a plain text turn and the prompt result. Not verified yet, and marked so below: model and
 * mode selection, tool_call updates, session/request_permission, session/cancel, session/close.
 *
 * Containment differs from one-shot: `agy acp` takes no --sandbox, --settings or --json-schema. The relay
 * declares no fs/terminal capabilities, answers every permission request with a reject option except reads
 * inside the session's own directory, and the guard still audits every tool call. The prompt already carries
 * the JSON contract, so the contract module parses the reply text.
 */
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildProcess } from 'node:child_process';
import { RelayError } from '../types/index.js';
import type { AgyBackend, AgyEvent, AgyResult, AgyRunSpec, AgyUsage, Effort } from '../types/index.js';
import { assertSafeArgs, slashSafe } from './args.js';
import { ACP_AUTH_REQUIRED, JsonRpcPeer, RPC_METHOD_NOT_FOUND, RpcError } from './jsonrpc.js';
import { DEFAULT_MAX_LINE_CHARS, LineSplitter } from './ndjson.js';
import { AUTH_PROMPT, AUTH_REQUIRED_MESSAGE, OneShotBackend } from './oneshot.js';
import { killTree, spawnNoShell, waitForSpawn } from './process.js';
import { TailBuffer, abortReason, lastLine } from './util.js';

export interface AcpBackendOptions {
  /** agy executable: a path, or a name looked up on PATH. */
  agyPath: string;
  /** Arguments placed before agy's own; tests use [fake-agy.mjs] with agyPath = node. */
  prefixArgs?: string[];
  /** Added to process.env for the agy process. */
  env?: Record<string, string>;
  /** Working directory of the `agy acp` process and of `agy models`/`agy usage`. Never the user's repo. */
  processCwd?: string;
  /** Extra check of the agy argv before every spawn (the guard's assertSafeAgyArgs). */
  checkArgs?: (args: readonly string[]) => void;
  /** Longest wait for `initialize` after a spawn. Default 60 s. */
  startTimeoutMs?: number;
  /** After session/cancel, how long to wait for the prompt to end before killing the process. Default 5 s. */
  cancelGraceMs?: number;
  /** Close the process after this long without a session; 0 keeps it. Default 10 min. */
  idleCloseMs?: number;
  /** Start a fresh process after this many sessions, once it is idle. Default 100. */
  recycleAfterSessions?: number;
  /** POSIX: time between SIGTERM and SIGKILL when killing. Default 2 s. */
  killGraceMs?: number;
  stderrTailChars?: number;
  maxLineChars?: number;
  /** Sent as clientInfo.version. */
  clientVersion?: string;
}

export const ACP_PROTOCOL_VERSION = 1;

/** Relay efforts mapped onto the ACP thought_level values agy 1.5.32 offers (low, medium, high, xhigh). */
const EFFORT_TO_THOUGHT: Record<Effort, string> = {
  none: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The agy process went away (exit, kill, or its browser-login prompt). */
class ProcessGone extends Error {
  constructor(
    message: string,
    readonly auth: boolean,
    readonly exitCode: number | null,
    readonly stderrTail: string,
  ) {
    super(message);
    this.name = 'ProcessGone';
  }
}

/** Raised inside run() when the run must stop (timeout, abort, callback error). */
const STOPPED = Symbol('stopped');
type StopReason = 'timeout' | 'abort' | 'callback';

interface SessionHandler {
  onUpdate(update: Obj): void;
  onPermission(params: Obj): unknown;
  onStderr(line: string): void;
}

/** One running `agy acp` process and its JSON-RPC connection. */
class AcpProcess {
  dead = false;
  sessionCount = 0;
  agentCapabilities: Obj = {};
  readonly sessions = new Map<string, SessionHandler>();
  readonly peer: JsonRpcPeer;
  readonly stderr: TailBuffer;
  private authPrompt = false;

  constructor(
    readonly child: ChildProcess,
    private readonly opts: { stderrTailChars: number; maxLineChars: number; killGraceMs: number },
    onExit: (proc: AcpProcess) => void,
  ) {
    this.stderr = new TailBuffer(opts.stderrTailChars);
    this.peer = new JsonRpcPeer(
      child.stdout!,
      child.stdin!,
      {
        onRequest: (method, params) => this.onRequest(method, params),
        onNotification: (method, params) => this.onNotification(method, params),
      },
      opts.maxLineChars,
    );
    const lines = new LineSplitter(opts.maxLineChars);
    child.stderr!.on('data', (c: Buffer) => {
      this.stderr.append(c.toString('utf8'));
      for (const line of lines.push(c)) {
        if (typeof line !== 'string') continue;
        for (const s of this.sessions.values()) s.onStderr(line);
        if (!this.authPrompt && AUTH_PROMPT.test(line)) {
          // agy wants a browser login and waits for a code on stdin that never comes: stop now (S0 F3).
          this.authPrompt = true;
          void this.kill();
        }
      }
    });
    child.once('exit', (code) => {
      this.dead = true;
      const tail = this.stderr.toString();
      const message = this.authPrompt
        ? AUTH_REQUIRED_MESSAGE
        : (lastLine(tail) ?? `agy acp exited with code ${String(code)}`);
      this.peer.close(new ProcessGone(message, this.authPrompt, code, tail));
      onExit(this);
    });
  }

  kill(): Promise<void> {
    this.dead = true;
    return killTree(this.child, this.opts.killGraceMs);
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission' && isObj(params)) {
      const handler = this.sessions.get(str(params.sessionId) ?? '');
      if (handler) return handler.onPermission(params);
      return { outcome: { outcome: 'cancelled' } };
    }
    // The relay declares no fs or terminal capability; anything else is refused.
    throw new RpcError(RPC_METHOD_NOT_FOUND, `agy-relay does not offer ${method}`);
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isObj(params) || !isObj(params.update)) return;
    this.sessions.get(str(params.sessionId) ?? '')?.onUpdate(params.update);
  }
}

export class AcpBackend implements AgyBackend {
  private readonly opts: Required<Omit<AcpBackendOptions, 'checkArgs' | 'processCwd'>> &
    Pick<AcpBackendOptions, 'checkArgs' | 'processCwd'>;
  private readonly util: OneShotBackend;
  private current: AcpProcess | undefined;
  private starting: Promise<AcpProcess> | undefined;
  private active = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(options: AcpBackendOptions) {
    this.opts = {
      prefixArgs: [],
      env: {},
      startTimeoutMs: 60_000,
      cancelGraceMs: 5_000,
      idleCloseMs: 10 * 60_000,
      recycleAfterSessions: 100,
      killGraceMs: 2_000,
      stderrTailChars: 4_096,
      maxLineChars: DEFAULT_MAX_LINE_CHARS,
      clientVersion: '0.0.0',
      ...options,
    };
    this.util = new OneShotBackend({
      agyPath: this.opts.agyPath,
      prefixArgs: this.opts.prefixArgs,
      env: this.opts.env,
      ...(this.opts.processCwd ? { utilityCwd: this.opts.processCwd } : {}),
      ...(this.opts.checkArgs ? { checkArgs: this.opts.checkArgs } : {}),
      killGraceMs: this.opts.killGraceMs,
    });
  }

  listModels(): Promise<string[]> {
    return this.util.listModels();
  }

  usage(): Promise<unknown> {
    return this.util.usage();
  }

  loginStatus(): Promise<boolean | undefined> {
    return this.util.loginStatus();
  }

  /** Stops the agy process. Later runs fail. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const proc = this.current ?? (await this.starting?.catch(() => undefined));
    this.current = undefined;
    if (proc && !proc.dead) await proc.kill();
  }

  /** pid of the running agy process, if any (tests). */
  get pid(): number | undefined {
    return this.current && !this.current.dead ? this.current.child.pid : undefined;
  }

  async run(spec: AgyRunSpec, onEvent: (e: AgyEvent) => void): Promise<AgyResult> {
    if (spec.signal.aborted) throw abortReason(spec.signal);
    if (this.closed) throw new RelayError('agy_failed', 'the ACP backend is closed');

    let stopReason: StopReason | null = null;
    let callbackError: unknown;
    const stopper = new AbortController();
    const halt = (reason: StopReason) => {
      if (stopReason !== null) return;
      stopReason = reason;
      stopper.abort();
    };
    const until = <T>(p: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        if (stopper.signal.aborted) return reject(STOPPED);
        const onStop = () => reject(STOPPED);
        stopper.signal.addEventListener('abort', onStop, { once: true });
        p.then(resolve, reject).finally(() => stopper.signal.removeEventListener('abort', onStop));
      });
    const emit = (e: AgyEvent) => {
      if (stopReason === 'callback') return;
      try {
        onEvent(e);
      } catch (err) {
        callbackError = err;
        halt('callback');
      }
    };

    const timer = setTimeout(() => halt('timeout'), spec.timeoutMs);
    const onAbort = () => halt('abort');
    spec.signal.addEventListener('abort', onAbort, { once: true });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.active++;

    let proc: AcpProcess | undefined;
    let sessionId = '';
    const turn = new TurnState(spec.cwd, emit);
    try {
      proc = await until(this.ensure());
      const created = await until(proc.peer.request('session/new', { cwd: spec.cwd, mcpServers: [] }));
      if (!isObj(created) || typeof created.sessionId !== 'string') {
        throw new RelayError('agy_failed', 'agy acp answered session/new without a sessionId');
      }
      sessionId = created.sessionId;
      turn.sessionId = sessionId;
      proc.sessionCount++;
      proc.sessions.set(sessionId, turn);

      const modeId = await until(this.setMode(proc, sessionId, created, spec.mode));
      const model = await until(this.selectModel(proc, sessionId, created, spec));
      emit({
        type: 'init',
        conversationId: sessionId,
        tools: [],
        permissionMode: `acp:${modeId}`,
        ...(model.model ? { model: model.model } : {}),
        raw: { cwd: spec.cwd, acp: { sessionId, modeId, model: model.model ?? null } },
      });
      if (model.error) return this.finish(turn.errorResult(model.error), emit);

      const started = Date.now();
      const prompt = proc.peer.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: slashSafe(spec.prompt) }],
      });
      prompt.catch(() => {});
      let answer: unknown;
      try {
        answer = await until(prompt);
      } catch (err) {
        if (err === STOPPED && !proc.dead) {
          proc.peer.notify('session/cancel', { sessionId });
          const settled = await Promise.race([
            prompt.then(
              () => true,
              () => true,
            ),
            delay(this.opts.cancelGraceMs).then(() => false),
          ]);
          if (!settled) await proc.kill();
        }
        throw err;
      }
      return this.finish(turn.result(answer, (Date.now() - started) / 1000), emit);
    } catch (err) {
      if (err === STOPPED) {
        switch (stopReason as StopReason | null) {
          case 'callback':
            throw callbackError;
          case 'abort':
            throw abortReason(spec.signal);
          default:
            throw new RelayError('agy_timeout', `agy did not finish within ${spec.timeoutMs} ms`, {
              stderrTail: proc?.stderr.toString() ?? '',
            });
        }
      }
      if (err instanceof ProcessGone) {
        const res = turn.errorResult(err.message, { exitCode: err.exitCode });
        if (err.stderrTail) res.stderrTail = err.stderrTail;
        return this.finish(res, emit);
      }
      if (err instanceof RpcError) {
        const message = err.code === ACP_AUTH_REQUIRED ? AUTH_REQUIRED_MESSAGE : `agy acp: ${err.message}`;
        return this.finish(turn.errorResult(message), emit);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      spec.signal.removeEventListener('abort', onAbort);
      if (proc && sessionId) {
        proc.sessions.delete(sessionId);
        if (!proc.dead && isObj(proc.agentCapabilities.sessionCapabilities)) {
          const caps = proc.agentCapabilities.sessionCapabilities;
          // Unverified with agy: frees the session in the long-lived process.
          if ('close' in caps) proc.peer.request('session/close', { sessionId }).catch(() => {});
        }
      }
      this.active--;
      this.afterRun(proc);
    }
  }

  private finish(result: AgyResult, emit: (e: AgyEvent) => void): AgyResult {
    emit({ type: 'result', result });
    return result;
  }

  private afterRun(proc: AcpProcess | undefined): void {
    if (this.active > 0 || this.closed) return;
    if (proc && !proc.dead && proc.sessionCount >= this.opts.recycleAfterSessions) {
      if (this.current === proc) this.current = undefined;
      void proc.kill();
      return;
    }
    if (this.opts.idleCloseMs > 0 && this.current) {
      this.idleTimer = setTimeout(() => {
        const idle = this.current;
        this.current = undefined;
        if (idle && this.active === 0) void idle.kill();
      }, this.opts.idleCloseMs);
      this.idleTimer.unref();
    }
  }

  private ensure(): Promise<AcpProcess> {
    if (this.current && !this.current.dead) return Promise.resolve(this.current);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<AcpProcess> {
    const args = ['acp'];
    assertSafeArgs(args);
    this.opts.checkArgs?.(args);
    const cwd = this.opts.processCwd ?? path.join(os.tmpdir(), 'agy-relay-util');
    mkdirSync(cwd, { recursive: true });
    const child = spawnNoShell({
      file: this.opts.agyPath,
      args: [...this.opts.prefixArgs, ...args],
      cwd,
      env: { ...process.env, ...this.opts.env },
    });
    await waitForSpawn(child, this.opts.agyPath);
    const proc = new AcpProcess(child, this.opts, (p) => {
      if (this.current === p) this.current = undefined;
    });
    const timer = setTimeout(() => void proc.kill(), this.opts.startTimeoutMs);
    try {
      const init = await proc.peer.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agy-relay', version: this.opts.clientVersion },
      });
      const version = isObj(init) ? init.protocolVersion : undefined;
      if (version !== ACP_PROTOCOL_VERSION) {
        await proc.kill();
        throw new RelayError(
          'agy_failed',
          `agy acp speaks ACP protocol version ${String(version)}; the relay supports ${ACP_PROTOCOL_VERSION}`,
        );
      }
      if (isObj(init) && isObj(init.agentCapabilities)) proc.agentCapabilities = init.agentCapabilities;
    } catch (err) {
      if (!proc.dead) await proc.kill();
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (this.closed) {
      await proc.kill();
      throw new RelayError('agy_failed', 'the ACP backend is closed');
    }
    this.current = proc;
    return proc;
  }

  /** Plan mode via session/set_mode (unverified with agy; agy advertises the mode in session/new). */
  private async setMode(proc: AcpProcess, sessionId: string, created: Obj, mode: AgyRunSpec['mode']) {
    const modes = isObj(created.modes) ? created.modes : {};
    const current = str(modes.currentModeId) ?? 'default';
    if (mode !== 'plan' || current === 'plan') return current;
    await proc.peer.request('session/set_mode', { sessionId, modeId: 'plan' });
    return 'plan';
  }

  /**
   * agy offers two ways to pick a model (unverified which one it honours): configOptions `model` (families such
   * as "gemini-4-hydrogen") plus `thought_level`, and `models.availableModels` (full ids such as
   * "gemini-4-hydrogen-medium", for session/set_model). The relay prefers the config options and falls back to
   * session/set_model when agy refuses them. An id agy does not offer ends the run as "unknown model".
   */
  private async selectModel(
    proc: AcpProcess,
    sessionId: string,
    created: Obj,
    spec: AgyRunSpec,
  ): Promise<{ model?: string; error?: string }> {
    const plan = planModel(created, spec.model, spec.effort);
    if (plan.error) return { error: plan.error };
    const setOption = (configId: string, value: string) =>
      proc.peer.request('session/set_config_option', { sessionId, configId, value });
    try {
      if (plan.setModel) await proc.peer.request('session/set_model', { sessionId, modelId: plan.setModel });
      if (plan.family) await setOption('model', plan.family);
      if (plan.thoughtLevel) await setOption('thought_level', plan.thoughtLevel);
    } catch (err) {
      if (plan.setModel) throw err;
      if (!(err instanceof RpcError) || !spec.model || !plan.modelIds.includes(spec.model)) throw err;
      await proc.peer.request('session/set_model', { sessionId, modelId: spec.model });
    }
    return plan.model ? { model: plan.model } : {};
  }
}

export interface ModelPlan {
  /** configOptions `model` value to set, when it differs from the current one. */
  family?: string;
  /** configOptions `thought_level` value to set. */
  thoughtLevel?: string;
  /** Full id for session/set_model, when agy offers the id but no matching config option. */
  setModel?: string;
  /** The model the session will use, as a full id when known. */
  model?: string;
  /** Model ids from models.availableModels. */
  modelIds: string[];
  error?: string;
}

/** Works out the session/set_config_option calls for a model id and effort (pure; exported for tests). */
export function planModel(created: Obj, model: string | undefined, effort: Effort | undefined): ModelPlan {
  const models = isObj(created.models) ? created.models : {};
  const modelIds = arr(models.availableModels)
    .map((m) => (isObj(m) ? str(m.modelId) : undefined))
    .filter((m): m is string => !!m);
  const options = arr(created.configOptions).filter(isObj);
  const option = (id: string) => options.find((o) => o.id === id);
  const values = (o: Obj | undefined) =>
    arr(o?.options)
      .map((v) => (isObj(v) ? str(v.value) : undefined))
      .filter((v): v is string => !!v);
  const modelOpt = option('model');
  const thoughtOpt = option('thought_level');
  const families = values(modelOpt);
  const levels = values(thoughtOpt);
  const currentFamily = str(modelOpt?.currentValue);
  const currentLevel = str(thoughtOpt?.currentValue);

  let family: string | undefined;
  let level = effort ? EFFORT_TO_THOUGHT[effort] : undefined;
  if (model) {
    const m = /^(.*)-(low|medium|high|xhigh)$/.exec(model);
    if (families.includes(model)) family = model;
    else if (m && families.includes(m[1]!)) {
      family = m[1];
      level ??= m[2];
    } else if (!modelIds.includes(model)) {
      const offered = modelIds.length > 0 ? modelIds : families;
      return {
        modelIds,
        error: `unknown model "${model}": agy acp offers ${offered.join(', ') || 'no models'}`,
      };
    }
  }
  const plan: ModelPlan = { modelIds };
  if (family && family !== currentFamily) plan.family = family;
  if (level && levels.includes(level) && (level !== currentLevel || plan.family)) plan.thoughtLevel = level;
  const finalFamily = family ?? currentFamily;
  const finalLevel = (level && levels.includes(level) ? level : undefined) ?? currentLevel;
  if (model && !family) {
    plan.model = model;
    if (model !== str(models.currentModelId)) plan.setModel = model;
  } else if (finalFamily) {
    const full = finalLevel ? `${finalFamily}-${finalLevel}` : finalFamily;
    plan.model = modelIds.includes(full) ? full : finalFamily;
  } else if (str(models.currentModelId)) plan.model = str(models.currentModelId);
  return plan;
}

/** Everything one session/prompt turn produced, turned into AgyEvents and an AgyResult. */
class TurnState implements SessionHandler {
  sessionId = '';
  private readonly stepIndex = new Map<string, number>();
  private readonly messages = new Map<string, string>();
  private readonly toolCalls = new Map<string, Obj>();
  private readonly denied: { action: string; display_name?: string }[] = [];
  private segment = 0;
  private lastUsage: AgyUsage | undefined;

  constructor(
    private readonly cwd: string,
    private readonly emit: (e: AgyEvent) => void,
  ) {}

  onStderr(line: string): void {
    this.emit({ type: 'stderr', line });
  }

  onUpdate(update: Obj): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textOf(update.content);
        const key = str(update.messageId) ?? `segment-${this.segment}`;
        this.messages.set(key, (this.messages.get(key) ?? '') + text);
        this.emit({
          type: 'step',
          stepIndex: this.index(`msg:${key}`),
          state: 'ACTIVE',
          stepType: 'agent_response',
          textDelta: text,
          raw: update,
        });
        return;
      }
      case 'agent_thought_chunk':
        this.emit({
          type: 'step',
          stepIndex: this.index(`thought:${str(update.messageId) ?? this.segment}`),
          state: 'ACTIVE',
          stepType: 'thought',
          raw: update,
        });
        return;
      case 'tool_call':
      case 'tool_call_update': {
        const id = str(update.toolCallId) ?? `tool-${this.toolCalls.size}`;
        const merged = { ...(this.toolCalls.get(id) ?? {}), ...stripNulls(update) };
        this.toolCalls.set(id, merged);
        this.segment++;
        this.emitTool(id, merged, toolState(str(merged.status)));
        return;
      }
      case 'usage_update': {
        const meta = isObj(update._meta) && isObj(update._meta.antigravity) ? update._meta.antigravity : {};
        const usage = toUsage(meta.turnUsage);
        if (usage) this.lastUsage = usage;
        this.emit({ type: 'unknown', raw: update });
        return;
      }
      default:
        this.emit({ type: 'unknown', raw: update });
    }
  }

  /**
   * session/request_permission (unverified with agy: the spike turn asked for none). Reads whose every
   * location is inside the session dir are allowed once (images the relay saved there, design §6.8); everything
   * else is rejected and reported as a denied action.
   */
  onPermission(params: Obj): unknown {
    const call = isObj(params.toolCall) ? params.toolCall : {};
    const id = str(call.toolCallId) ?? `tool-${this.toolCalls.size}`;
    const merged = { ...(this.toolCalls.get(id) ?? {}), ...stripNulls(call) };
    this.toolCalls.set(id, merged);
    const options = arr(params.options).filter(isObj);
    const pick = (...kinds: string[]) => {
      for (const k of kinds) {
        const o = options.find((x) => x.kind === k && typeof x.optionId === 'string');
        if (o) return { outcome: { outcome: 'selected', optionId: o.optionId } };
      }
      return undefined;
    };
    const paths = locationPaths(merged);
    if (merged.kind === 'read' && paths.length > 0 && paths.every((p) => inside(this.cwd, p))) {
      const allow = pick('allow_once');
      if (allow) return allow;
    }
    const name = toolNameOf(merged);
    const title = str(merged.title);
    this.denied.push(title ? { action: name, display_name: title } : { action: name });
    this.emitTool(id, merged, 'ERROR', 'the relay denied permission');
    return pick('reject_once', 'reject_always') ?? { outcome: { outcome: 'cancelled' } };
  }

  result(answer: unknown, durationSeconds: number): AgyResult {
    const a = isObj(answer) ? answer : {};
    const stop = str(a.stopReason) ?? 'unknown';
    const status = stop === 'end_turn' ? 'SUCCESS' : stop === 'cancelled' ? 'CANCELED' : 'ERROR';
    const res: AgyResult = {
      conversationId: this.sessionId,
      status,
      response: this.response(),
      exitCode: 0,
      durationSeconds,
    };
    if (status === 'ERROR') res.error = `agy stopped the turn: ${stop}`;
    const usage = toUsage(a.usage) ?? this.lastUsage;
    if (usage) res.usage = usage;
    if (this.denied.length > 0) res.deniedActions = [...this.denied];
    return res;
  }

  /** `gone`: agy exited without answering the prompt (synthetic, as in one-shot mode). */
  errorResult(error: string, gone?: { exitCode: number | null }): AgyResult {
    const res: AgyResult = {
      conversationId: this.sessionId,
      status: 'ERROR',
      response: this.response(),
      error,
      exitCode: gone ? gone.exitCode : 0,
    };
    if (gone) res.synthetic = true;
    if (this.denied.length > 0) res.deniedActions = [...this.denied];
    return res;
  }

  /** The last agent message: the final answer comes after any tool calls. */
  private response(): string {
    let last = '';
    for (const text of this.messages.values()) last = text;
    return last;
  }

  private index(key: string): number {
    let i = this.stepIndex.get(key);
    if (i === undefined) {
      i = this.stepIndex.size;
      this.stepIndex.set(key, i);
    }
    return i;
  }

  private emitTool(id: string, call: Obj, state: string, error?: string): void {
    const name = toolNameOf(call);
    const parameters = toolParameters(call);
    this.emit({
      type: 'step',
      stepIndex: this.index(`tool:${id}`),
      state,
      stepType: 'tool',
      toolName: name,
      toolInfo: {
        name,
        ...(parameters !== undefined ? { parameters } : {}),
        ...(call.rawOutput !== undefined ? { output: call.rawOutput } : {}),
        ...(error ? { error: { type: 'permission', message: error } } : {}),
      },
      raw: call,
    });
  }
}

function stripNulls(o: Obj): Obj {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
}

function textOf(content: unknown): string {
  if (isObj(content)) return content.type === 'text' ? (str(content.text) ?? '') : '';
  return arr(content)
    .map((c) => textOf(c))
    .join('');
}

function toolState(status: string | undefined): string {
  if (status === 'completed') return 'DONE';
  if (status === 'failed') return 'ERROR';
  return 'ACTIVE';
}

/**
 * ACP tool calls carry a kind and a title, not agy's internal tool name. Use a name from _meta when agy sends
 * one; otherwise "read" maps to read_file (so the guard tolerates reads inside the workspace, as in one-shot
 * mode) and every other kind to "acp_<kind>", which the guard reports.
 */
function toolNameOf(call: Obj): string {
  const meta = isObj(call._meta) ? call._meta : {};
  const agy = isObj(meta.antigravity) ? meta.antigravity : {};
  const named = str(agy.toolName) ?? str(meta.toolName);
  if (named) return named;
  const kind = str(call.kind) ?? 'other';
  return kind === 'read' ? 'read_file' : `acp_${kind}`;
}

function locationPaths(call: Obj): string[] {
  return arr(call.locations)
    .map((l) => (isObj(l) ? str(l.path) : undefined))
    .filter((p): p is string => !!p);
}

function toolParameters(call: Obj): unknown {
  const locations = locationPaths(call).map((p) => ({ path: p }));
  const input = call.rawInput;
  if (locations.length === 0) return input;
  if (isObj(input)) return { ...input, locations };
  return input === undefined ? { locations } : { input, locations };
}

function inside(root: string, p: string): boolean {
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path;
  const rel = api.relative(api.resolve(root), api.resolve(root, p));
  return rel === '' || (!rel.startsWith('..') && !api.isAbsolute(rel));
}

function toUsage(u: unknown): AgyUsage | undefined {
  if (!isObj(u)) return undefined;
  const input = num(u.inputTokens);
  const output = num(u.outputTokens);
  if (input === undefined && output === undefined) return undefined;
  const usage: AgyUsage = {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    total_tokens: num(u.totalTokens) ?? (input ?? 0) + (output ?? 0),
  };
  const thinking = num(u.thoughtTokens);
  const cached = num(u.cachedReadTokens);
  if (thinking !== undefined) usage.thinking_tokens = thinking;
  if (cached !== undefined) usage.cache_read_tokens = cached;
  return usage;
}
