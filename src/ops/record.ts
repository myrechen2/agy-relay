/**
 * Record mode (T14, docs/02 §7 `record`): one directory per request with everything needed to understand or
 * replay it. Off by default: recordings contain the full conversation (code, command output) in plain text.
 *
 *   <dir>/<UTC time>-<requestId>/
 *     request.json        { requestId, sessionKey, receivedAt, headers (authorization removed), body }
 *     prompt-<n>.txt      the rendered prompt of attempt n
 *     agy-<n>.ndjson      agy events of attempt n, as agy printed them where possible (init/step raw objects)
 *     sse.ndjson          every SSE event sent to Codex
 *     outcome.json        status, attempts, usage, decision or error
 *
 * Implements relay-core's Recorder interface structurally (ops does not import core).
 * Writes are synchronous and small; relay-core wraps every call, so a write error stops recording for that
 * request without failing it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgyEvent, AgyResult, CanonicalRequest, ResponsesStreamEvent } from '../types/index.js';
import { REDACTED, redact } from './logger.js';

/** What relay-core passes to begin(); a structural subset of its PreparedRequest. */
export interface RecordedRequestInfo {
  requestId: string;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  request: CanonicalRequest;
}

export interface FileRecorderOptions {
  /** Values to scrub wherever they appear (the relay key). */
  secrets?: string[];
  now?: () => Date;
}

export interface FileTurnRecorder {
  readonly dir: string;
  prompt(n: number, text: string): void;
  agyEvent(n: number, event: AgyEvent): void;
  result(n: number, result: AgyResult): void;
  sse(event: ResponsesStreamEvent): void;
  finish(outcome: unknown): void;
}

export interface FileRecorder {
  readonly root: string;
  begin(info: RecordedRequestInfo): FileTurnRecorder;
}

/** agy's stdout line shape for an event, rebuilt from the parsed form (raw where the backend kept it). */
export function agyEventToLine(e: AgyEvent): unknown {
  switch (e.type) {
    case 'init':
    case 'step':
    case 'unknown':
      return e.raw;
    case 'stderr':
      return { relay_stderr: e.line };
    case 'result':
      return { event: 'result', result: resultToWire(e.result) };
  }
}

/** AgyResult -> agy's `result` payload (snake_case), dropping relay-only fields. */
export function resultToWire(r: AgyResult): Record<string, unknown> {
  const out: Record<string, unknown> = {
    conversation_id: r.conversationId,
    status: r.status,
    response: r.response,
  };
  if (r.structuredOutput !== undefined) out.structured_output = r.structuredOutput;
  if (r.error !== undefined) out.error = r.error;
  if (r.deniedActions !== undefined) out.denied_actions = r.deniedActions;
  if (r.usage !== undefined) out.usage = r.usage;
  if (r.durationSeconds !== undefined) out.duration_seconds = r.durationSeconds;
  return out;
}

function stamp(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

export function createFileRecorder(root: string, opts: FileRecorderOptions = {}): FileRecorder {
  const secrets = opts.secrets ?? [];
  const now = opts.now ?? (() => new Date());
  // Prompts are the point of a recording; only secrets are scrubbed.
  const scrub = (v: unknown) => redact(v, { logPrompts: true, secrets });
  const json = (v: unknown) => JSON.stringify(scrub(v));

  return {
    root,
    begin(info) {
      const at = now();
      const safeId = info.requestId.replace(/[^A-Za-z0-9_-]/g, '_');
      const dir = path.join(root, `${stamp(at)}-${safeId}`);
      mkdirSync(dir, { recursive: true });
      const headers: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(info.headers)) {
        headers[k] = k.toLowerCase() === 'authorization' ? REDACTED : v;
      }
      writeFileSync(
        path.join(dir, 'request.json'),
        JSON.stringify(
          scrub({
            requestId: info.requestId,
            sessionKey: info.request.sessionKey,
            turnId: info.request.turnId,
            receivedAt: at.toISOString(),
            tools: info.request.tools.map((t) => t.name),
            headers,
            body: info.body,
          }),
          null,
          2,
        ),
      );
      return {
        dir,
        prompt(n, text) {
          writeFileSync(path.join(dir, `prompt-${n}.txt`), scrub(text) as string);
        },
        agyEvent(n, event) {
          appendFileSync(path.join(dir, `agy-${n}.ndjson`), json(agyEventToLine(event)) + '\n');
        },
        result(n, result) {
          writeFileSync(
            path.join(dir, `result-${n}.json`),
            JSON.stringify(
              scrub({
                ...resultToWire(result),
                exitCode: result.exitCode,
                synthetic: result.synthetic,
                stderrTail: result.stderrTail,
              }),
              null,
              2,
            ),
          );
        },
        sse(event) {
          appendFileSync(path.join(dir, 'sse.ndjson'), json(event) + '\n');
        },
        finish(outcome) {
          writeFileSync(path.join(dir, 'outcome.json'), JSON.stringify(scrub(outcome), null, 2));
        },
      };
    },
  };
}

export interface Recording {
  dir: string;
  request: { requestId: string; sessionKey?: string; headers: Record<string, unknown>; body: unknown };
  /** Rendered prompts, by attempt (index 0 = attempt 1). */
  prompts: string[];
  /** agy stdout-shaped events per attempt; `{ relay_stderr }` entries are stderr lines. */
  attempts: unknown[][];
  sse: ResponsesStreamEvent[];
  outcome?: unknown;
}

function readNdjson(file: string): unknown[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as unknown);
}

/** Reads one request directory written by createFileRecorder. */
export function readRecording(dir: string): Recording {
  const request = JSON.parse(readFileSync(path.join(dir, 'request.json'), 'utf8')) as Recording['request'];
  const files = readdirSync(dir);
  const attemptNumbers = [
    ...new Set(
      files.flatMap((f) => {
        const m = /^(?:prompt|agy)-(\d+)\.(?:txt|ndjson)$/.exec(f);
        return m ? [Number(m[1])] : [];
      }),
    ),
  ].sort((a, b) => a - b);
  const rec: Recording = {
    dir,
    request,
    prompts: attemptNumbers.map((n) => {
      const p = path.join(dir, `prompt-${n}.txt`);
      return existsSync(p) ? readFileSync(p, 'utf8') : '';
    }),
    attempts: attemptNumbers.map((n) => readNdjson(path.join(dir, `agy-${n}.ndjson`))),
    sse: readNdjson(path.join(dir, 'sse.ndjson')) as ResponsesStreamEvent[],
  };
  const outcome = path.join(dir, 'outcome.json');
  if (existsSync(outcome)) rec.outcome = JSON.parse(readFileSync(outcome, 'utf8')) as unknown;
  return rec;
}
