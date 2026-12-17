/**
 * relay-core (M9, T9): the pipeline for one `POST /v1/responses` (docs/02 §5).
 *
 *   prepare():  body -> CanonicalRequest (codec), then the tool allowlist (prompt module; the only place it is applied)
 *   run():      response.created -> keepalive -> queue slot -> isolation -> [render -> agy -> audit -> parse]* -> items
 *               -> response.completed | response.failed
 *
 * Writing bytes to the socket is the http layer's job: run() hands it typed events through `send`.
 */
import { randomUUID } from 'node:crypto';
import { ResponseStream, decodeResponsesRequest, randomIds, toResponsesUsage } from '../codec/index.js';
import type { CodecWarning, IdSource } from '../codec/index.js';
import { classifyAgyFailure, createContractParser, degradedDecision } from '../contract/index.js';
import { createGuard } from '../guard/index.js';
import type { WorkspaceGuard } from '../guard/index.js';
import { prepareImages } from '../media/index.js';
import {
  applyToolAllowlist,
  buildContractSchema,
  renderPrompt,
  writeContractSchema,
} from '../prompt/index.js';
import { RelayError } from '../types/index.js';
import type {
  AgyBackend,
  AgyEvent,
  AgyResult,
  AgyUsage,
  CanonicalRequest,
  Effort,
  ModelDecision,
  RelayConfig,
  ResponsesStreamEvent,
} from '../types/index.js';
import { Semaphore } from './semaphore.js';
import { noopRecorder } from './recorder.js';
import type { Recorder, TurnRecorder } from './recorder.js';

/** Structural subset of the ops logger, so core does not depend on ops. */
export interface CoreLogger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child?(fields: Record<string, unknown>): CoreLogger;
}

const silentLogger: CoreLogger = { debug() {}, info() {}, warn() {}, error() {} };

export interface RelayCoreOptions {
  config: RelayConfig;
  backend: AgyBackend;
  /** Default: createGuard(config, { logger }). */
  guard?: WorkspaceGuard;
  logger?: CoreLogger;
  /** Record/replay (T14). Default: records nothing. */
  recorder?: Recorder;
  /** Id source for response/item/call ids; tests pass sequentialIds(). */
  ids?: IdSource;
  /** How long `agy models` output is cached. Default 5 min. */
  modelsCacheMs?: number;
  /** How long `agy usage` output is cached (docs/02 §6.9). Default 60 s. */
  usageCacheMs?: number;
}

export type RequestHeaders = Record<string, string | string[] | undefined>;

export interface PreparedRequest {
  requestId: string;
  /** The request body as received (for the recorder). */
  body: unknown;
  /** Request headers as received. Contains `authorization`: never log or record without redacting. */
  headers: RequestHeaders;
  request: CanonicalRequest;
  warnings: CodecWarning[];
  /** Tool names Codex offered but the allowlist removed (for logs). */
  droppedTools: string[];
}

/** May return a promise (a socket write); a throw or rejection is treated as "client gone". */
export type EventSender = (event: ResponsesStreamEvent) => void | Promise<void>;

export interface RunOutcome {
  status: 'completed' | 'failed' | 'aborted';
  responseId: string;
  decision?: ModelDecision;
  error?: RelayError;
  /** agy runs made (1 + retries). */
  attempts: number;
  usage?: AgyUsage;
  durationMs: number;
}

export interface RelayCore {
  readonly config: RelayConfig;
  /** Decodes and checks a request. Throws RelayError('bad_request') before any byte is streamed. */
  prepare(body: unknown, headers?: RequestHeaders): PreparedRequest;
  /** Streams one response through `send`. Never throws; errors become response.failed. */
  run(prepared: PreparedRequest, send: EventSender, signal: AbortSignal): Promise<RunOutcome>;
  /** Codex model aliases from the config plus `agy models` (cached). */
  listModels(): Promise<string[]>;
  /** `agy usage` output (cached). */
  usage(): Promise<unknown>;
  /** Requests running / waiting for the agy slot. */
  stats(): { running: number; waiting: number };
}

/** Thrown into a run's AbortController when the guard says abort. */
class GuardAbort extends Error {
  constructor(readonly reason: string) {
    super(`guard: ${reason}`);
    this.name = 'GuardAbort';
  }
}

/** Raised by emit() when the client is gone. */
class ClientGone extends Error {
  constructor(cause?: unknown) {
    super('client disconnected', { cause });
    this.name = 'ClientGone';
  }
}

export function guardRepairNote(reason: string): string {
  return [
    `Your previous attempt was stopped by the relay's guard (${reason}).`,
    'You must not use any tools of your own: do not read files, list directories or run commands yourself.',
    'Everything you need is in this prompt. To act, put tool calls in "tool_calls" and Codex will run them.',
    'Reply with the JSON object only.',
  ].join('\n');
}

export function deniedRepairNote(actions: string[]): string {
  return [
    `You tried to run something yourself (${[...new Set(actions)].join(', ')}) and it was denied: you cannot run commands or edit files.`,
    'Ask Codex to do it instead by putting the call in "tool_calls" (for example exec_command).',
  ].join('\n');
}

export function addUsage(a: AgyUsage | undefined, b: AgyUsage | undefined): AgyUsage | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return a;
  const sum: AgyUsage = {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
  };
  if (a.thinking_tokens !== undefined || b.thinking_tokens !== undefined)
    sum.thinking_tokens = (a.thinking_tokens ?? 0) + (b.thinking_tokens ?? 0);
  if (a.cache_read_tokens !== undefined || b.cache_read_tokens !== undefined)
    sum.cache_read_tokens = (a.cache_read_tokens ?? 0) + (b.cache_read_tokens ?? 0);
  return sum;
}

/** config.models key that applies to every Codex model name without an entry of its own. */
export const DEFAULT_MODEL_KEY = '*';

/** agy model ids carry their thinking level as a suffix (spike S0 run 2): gemini-4-hydrogen-medium. */
const AGY_LEVEL_SUFFIX = /^(.+)-(low|medium|high|xhigh)$/;

/** Relay efforts mapped onto agy's levels (low, medium, high, xhigh), as the ACP backend does. */
const EFFORT_TO_LEVEL: Record<Effort, string> = {
  none: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
};

/**
 * Codex model name -> agy model and effort (docs/02 §6.4). reasoning.effort beats the configured effort.
 * Lookup: the exact name, then (unless the name is itself an agy model id with a level suffix) the "*" entry,
 * then the name itself. agy is always given a --model: plan mode fails with "plan model not specified"
 * without one (spike S0 F1).
 *
 * When the agy model id has a level suffix, the effort picks the suffix instead of being sent as --effort:
 * agy rejects `--model gemini-4-hydrogen-medium --effort low` as conflicting.
 */
export function resolveModel(
  config: RelayConfig,
  model: string,
  effort: Effort | undefined,
): { agyModel: string; effort?: Effort } {
  const entry =
    config.models[model] ?? (AGY_LEVEL_SUFFIX.test(model) ? undefined : config.models[DEFAULT_MODEL_KEY]);
  const agyModel = entry?.agyModel ?? model;
  const e = effort ?? entry?.effort;
  const suffixed = AGY_LEVEL_SUFFIX.exec(agyModel);
  if (suffixed) return { agyModel: e ? `${suffixed[1]}-${EFFORT_TO_LEVEL[e]}` : agyModel };
  return e ? { agyModel, effort: e } : { agyModel };
}

/** Adds a next step to error messages Codex shows the user. */
function userFacing(err: RelayError): RelayError {
  if (err.code === 'auth_required' && !/agy login/.test(err.message)) {
    return new RelayError(
      err.code,
      `${err.message} - run "agy login" in a terminal, then retry.`,
      err.detail,
    );
  }
  return err;
}

function toRelayError(err: unknown): RelayError {
  if (err instanceof RelayError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new RelayError('internal', `agy-relay internal error: ${message}`);
}

interface Cached<T> {
  at: number;
  value: T;
}

export function createRelayCore(opts: RelayCoreOptions): RelayCore {
  const { config, backend } = opts;
  const baseLogger = opts.logger ?? silentLogger;
  const guard = opts.guard ?? createGuard(config, { logger: baseLogger });
  const recorder = opts.recorder ?? noopRecorder;
  const ids = opts.ids ?? randomIds;
  const slots = new Semaphore(config.concurrency);
  const modelsCacheMs = opts.modelsCacheMs ?? 300_000;
  const usageCacheMs = opts.usageCacheMs ?? 60_000;
  let modelsCache: Cached<string[]> | undefined;
  let usageCache: Cached<unknown> | undefined;

  function prepare(body: unknown, headers: RequestHeaders = {}): PreparedRequest {
    // The codec keeps every function tool; the allowlist is applied here, once, with the prompt module's rules
    // (exact names and "ns.*"), so the prompt, the contract schema and the parser all see the same list.
    const { request, warnings } = decodeResponsesRequest(body, { headers });
    const allowed = applyToolAllowlist(request.tools, config.tools.allow);
    const kept = new Set(allowed.map((t) => t.name));
    const droppedTools = request.tools.filter((t) => !kept.has(t.name)).map((t) => t.name);
    return {
      requestId: `req_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      body,
      headers,
      request: { ...request, tools: allowed },
      warnings,
      droppedTools,
    };
  }

  async function run(prepared: PreparedRequest, send: EventSender, signal: AbortSignal): Promise<RunOutcome> {
    const started = Date.now();
    const { request: req, requestId } = prepared;
    const log =
      baseLogger.child?.({ requestId, sessionKey: req.sessionKey, turnId: req.turnId }) ?? baseLogger;
    const rec: TurnRecorder = safeRecorder(recorder, prepared, log);
    const stream = new ResponseStream({ ids });

    // ---- event writing: serialised, and a failed write means the client is gone ----
    let chain: Promise<void> = Promise.resolve();
    let gone = false;
    const clientGone = new AbortController();
    const emit = (event: ResponsesStreamEvent): Promise<void> => {
      chain = chain.then(async () => {
        if (gone) throw new ClientGone();
        rec.sse(event);
        try {
          await send(event);
        } catch (err) {
          gone = true;
          clientGone.abort(new ClientGone(err));
          throw new ClientGone(err);
        }
      });
      return chain;
    };
    const runSignal = AbortSignal.any([signal, clientGone.signal]);

    let keepalive: NodeJS.Timeout | undefined;
    const stopKeepalive = () => {
      if (keepalive) clearInterval(keepalive);
      keepalive = undefined;
    };
    let attempts = 0;
    let usage: AgyUsage | undefined;
    let release: (() => void) | undefined;
    let isolation: Awaited<ReturnType<WorkspaceGuard['prepare']>> | undefined;

    const outcome = (status: RunOutcome['status'], extra: Partial<RunOutcome> = {}): RunOutcome => {
      const o: RunOutcome = {
        status,
        responseId: stream.responseId,
        attempts,
        durationMs: Date.now() - started,
        ...extra,
      };
      if (usage) o.usage = usage;
      rec.finish(o);
      return o;
    };

    for (const w of prepared.warnings) log.debug('codec warning', { code: w.code, detail: w.message });

    try {
      await emit(stream.created());
      keepalive = setInterval(() => {
        if (!stream.isFinished) emit(stream.inProgress()).catch(() => {});
      }, config.keepaliveMs);

      log.info('request received', {
        model: req.model,
        turnCount: req.turns.length,
        tools: req.tools.map((t) => t.name),
        droppedTools: prepared.droppedTools,
        allowParallel: req.allowParallel,
        queued: slots.running >= config.concurrency,
      });
      release = await slots.acquire(config.queueTimeoutMs, runSignal);
      isolation = await guard.prepare(req.sessionKey);

      const decision = await decide(req, isolation, runSignal, log, rec, {
        onAttempt: () => attempts++,
        onUsage: (u) => (usage = addUsage(usage, u)),
      });

      stopKeepalive();
      for (const e of stream.decision(decision)) await emit(e);
      await emit(stream.completed(usage ? toResponsesUsage(usage) : undefined));
      log.info('response completed', {
        attempts,
        toolCalls: decision.toolCalls.map((c) => c.name),
        messageChars: decision.message.length,
        degraded: decision.degraded,
        usage,
        durationMs: Date.now() - started,
      });
      return outcome('completed', { decision });
    } catch (err) {
      stopKeepalive();
      if (runSignal.aborted || err instanceof ClientGone) {
        log.info('request aborted: client disconnected', { attempts, durationMs: Date.now() - started });
        return outcome('aborted');
      }
      const relayErr = userFacing(toRelayError(err));
      const level = relayErr.code === 'internal' ? 'error' : 'warn';
      log[level]('response failed', { code: relayErr.code, error: relayErr.message, attempts });
      try {
        if (!stream.isFinished) await emit(stream.failed(relayErr));
      } catch {
        return outcome('aborted', { error: relayErr });
      }
      return outcome('failed', { error: relayErr });
    } finally {
      stopKeepalive();
      if (isolation) {
        await isolation
          .dispose()
          .catch((e: unknown) => log.warn('could not remove isolated dir', { error: e }));
      }
      release?.();
    }
  }

  /** The retry loop of docs/02 §6.2 / §5. Returns a decision or throws RelayError. */
  async function decide(
    req: CanonicalRequest,
    isolation: Awaited<ReturnType<WorkspaceGuard['prepare']>>,
    signal: AbortSignal,
    log: CoreLogger,
    rec: TurnRecorder,
    hooks: { onAttempt: () => void; onUsage: (u: AgyUsage | undefined) => void },
  ): Promise<ModelDecision> {
    const parser = createContractParser({ allowParallel: req.allowParallel });
    const schema = await writeContractSchema(
      isolation.cwd,
      buildContractSchema(req.tools, { allowParallel: req.allowParallel }),
    );
    const images = await prepareImages(req, isolation.cwd);
    if (images.saved.length > 0 || images.skipped > 0) {
      log.debug('images prepared for agy', {
        saved: images.saved.map((i) => ({ file: i.relPath, bytes: i.bytes })),
        skipped: images.skipped,
      });
    }
    const { agyModel, effort } = resolveModel(config, req.model, req.effort);
    const maxAttempts = 1 + config.contract.maxRetries;
    let repair: string | undefined;
    let last: AgyResult | undefined;

    for (let attempt = 1; ; attempt++) {
      hooks.onAttempt();
      const prompt = renderPrompt(req, {
        toolResultMaxBytes: config.contract.toolResultMaxBytes,
        renderImage: images.renderImage,
        imagesAsFiles: images.saved.length > 0,
        ...(repair ? { repairNote: repair } : {}),
      });
      rec.prompt(attempt, prompt.text);
      if (attempt === 1 && (prompt.shrunkToolResults > 0 || prompt.omittedTurns > 0)) {
        log.warn('conversation cut to fit agy input limit', {
          promptBytes: prompt.bytes,
          shrunkToolResults: prompt.shrunkToolResults,
          omittedTurns: prompt.omittedTurns,
        });
      }
      log.debug('agy run starting', {
        attempt,
        agyModel,
        effort,
        promptBytes: prompt.bytes,
        promptSha256: prompt.sha256.slice(0, 16),
        truncatedToolResults: prompt.truncatedToolResults,
        images: prompt.images,
        ...(config.logPrompts ? { prompt: prompt.text } : {}),
      });

      const attemptAbort = new AbortController();
      const warned = new Set<string>();
      const onEvent = (e: AgyEvent) => {
        rec.agyEvent(attempt, e);
        if (e.type === 'stderr') log.debug('agy stderr', { line: e.line });
        const verdict = guard.audit(e);
        if (verdict.ok) return;
        if (verdict.severity === 'abort') {
          log.warn('guard: aborting agy run', { attempt, reason: verdict.reason });
          attemptAbort.abort(new GuardAbort(verdict.reason));
        } else if (!warned.has(verdict.reason)) {
          warned.add(verdict.reason);
          log.warn('guard: agy used its own tools', { attempt, reason: verdict.reason });
        }
      };

      let result: AgyResult;
      try {
        result = await backend.run(
          {
            ...guard.runSpecFor(isolation),
            prompt: prompt.text,
            model: agyModel,
            ...(effort ? { effort } : {}),
            jsonSchemaPath: schema.path,
            timeoutMs: config.agy.timeoutMs,
            signal: AbortSignal.any([signal, attemptAbort.signal]),
          },
          onEvent,
        );
      } catch (err) {
        if (signal.aborted) throw err;
        const guardAbort = attemptAbort.signal.reason;
        if (guardAbort instanceof GuardAbort) {
          if (attempt < maxAttempts) {
            repair = guardRepairNote(guardAbort.reason);
            continue;
          }
          throw new RelayError(
            'guard_abort',
            `the guard stopped agy on every attempt (${guardAbort.reason})`,
          );
        }
        throw err;
      }
      last = result;
      rec.result(attempt, result);
      hooks.onUsage(result.usage);

      const parsed = parser.parse(result, req.tools);
      if (parsed.ok) return parsed.decision;

      log.warn('agy output rejected', {
        attempt,
        kind: parsed.kind,
        error: parsed.error,
        status: result.status,
      });
      if (parsed.kind === 'agy_error_fatal') {
        const failure = classifyAgyFailure(result);
        throw new RelayError(failure?.code ?? 'agy_failed', parsed.error);
      }
      if (attempt < maxAttempts) {
        repair = parsed.kind === 'invalid_output' ? parser.repairNote(parsed.error) : undefined;
        if (repair && result.deniedActions && result.deniedActions.length > 0) {
          // Headless agy auto-denies its own commands and then often answers with nothing (spike S0 run 2).
          repair += '\n' + deniedRepairNote(result.deniedActions.map((d) => d.display_name ?? d.action));
        }
        continue;
      }
      if (parsed.kind === 'agy_error_retryable') {
        // Nothing usable to show; let Codex retry the request (any code but rate_limit_exceeded reads as a drop).
        throw new RelayError('agy_failed', parsed.error);
      }
      log.warn('contract failed after retries; answering in plain text', { attempts: attempt });
      return degradedDecision(last);
    }
  }

  async function listModels(): Promise<string[]> {
    const aliases = Object.keys(config.models).filter((k) => k !== DEFAULT_MODEL_KEY);
    const now = Date.now();
    if (!modelsCache || now - modelsCache.at > modelsCacheMs) {
      try {
        modelsCache = { at: now, value: await backend.listModels() };
      } catch (err) {
        baseLogger.warn('agy models failed; listing configured aliases only', { error: err });
        return [...new Set(aliases)];
      }
    }
    return [...new Set([...aliases, ...modelsCache.value])];
  }

  async function usage(): Promise<unknown> {
    const now = Date.now();
    if (usageCache && now - usageCache.at <= usageCacheMs) return usageCache.value;
    const value = await backend.usage();
    usageCache = { at: now, value };
    return value;
  }

  return {
    config,
    prepare,
    run,
    listModels,
    usage,
    stats: () => ({ running: slots.running, waiting: slots.waiting }),
  };
}

/** A recorder must never break a request: every call is wrapped. */
function safeRecorder(recorder: Recorder, prepared: PreparedRequest, log: CoreLogger): TurnRecorder {
  let inner: TurnRecorder;
  try {
    inner = recorder.begin(prepared);
  } catch (err) {
    log.warn('recorder failed to start', { error: err });
    return noopRecorder.begin(prepared);
  }
  let failed = false;
  const wrap =
    <A extends unknown[]>(fn: (...a: A) => void) =>
    (...a: A) => {
      if (failed) return;
      try {
        fn(...a);
      } catch (err) {
        failed = true;
        log.warn('recorder failed; recording stopped for this request', { error: err });
      }
    };
  return {
    prompt: wrap((n, text) => inner.prompt(n, text)),
    agyEvent: wrap((n, e) => inner.agyEvent(n, e)),
    result: wrap((n, r) => inner.result(n, r)),
    sse: wrap((e) => inner.sse(e)),
    finish: wrap((o) => inner.finish(o)),
  };
}
