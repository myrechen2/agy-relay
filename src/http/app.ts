/**
 * The Hono app (T10, docs/02 §2): POST /v1/responses (SSE), GET /v1/models, GET /relay/usage, GET /healthz.
 * Bearer auth on everything but /healthz. A client disconnect aborts the request, which kills agy.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { stream } from 'hono/streaming';
import { formatSseEvent } from '../codec/index.js';
import type { CoreLogger, RelayCore } from '../core/index.js';
import { RelayError } from '../types/index.js';
import type { RelayErrorCode } from '../types/index.js';

export interface AppOptions {
  core: RelayCore;
  /** The shared key Codex sends as `Authorization: Bearer <key>`. */
  apiKey: string;
  logger?: CoreLogger;
  /** Largest accepted request body. Default 64 MiB (screenshots arrive as base64 in the body). */
  maxBodyBytes?: number;
}

const silent: CoreLogger = { debug() {}, info() {}, warn() {}, error() {} };

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** Constant-time comparison of the bearer token (hashing first makes the lengths equal). */
export function checkBearer(header: string | undefined, apiKey: string): boolean {
  if (!header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m || !m[1]) return false;
  return timingSafeEqual(digest(m[1].trim()), digest(apiKey));
}

const STATUS: Partial<Record<RelayErrorCode, 400 | 401 | 413 | 500 | 502>> = {
  bad_request: 400,
  unauthorized: 401,
};

/** OpenAI-style error body for non-streaming failures. */
function errorBody(code: string, message: string, type = 'invalid_request_error') {
  return { error: { message, type, code } };
}

export function createApp(opts: AppOptions): Hono {
  const { core, apiKey } = opts;
  const log = opts.logger ?? silent;
  const maxBodyBytes = opts.maxBodyBytes ?? 64 * 1024 * 1024;
  const app = new Hono();

  app.get('/healthz', (c) => c.json({ ok: true }));

  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz') return next();
    if (!checkBearer(c.req.header('authorization'), apiKey)) {
      log.warn('rejected request with a missing or wrong key', { method: c.req.method, path: c.req.path });
      return c.json(errorBody('unauthorized', 'missing or invalid API key for agy-relay'), 401);
    }
    return next();
  });

  app.post('/v1/responses', async (c) => {
    const body = await readJson(c, maxBodyBytes);
    if (body instanceof Response) return body;

    let prepared;
    try {
      prepared = core.prepare(body, c.req.header());
    } catch (err) {
      const e = err instanceof RelayError ? err : new RelayError('internal', String(err));
      log.warn('bad request', { code: e.code, error: e.message });
      return c.json(errorBody(e.code, e.message), STATUS[e.code] ?? 500);
    }

    c.header('Content-Type', 'text/event-stream; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    c.header('X-Accel-Buffering', 'no');
    c.header('x-request-id', prepared.requestId);
    const disconnected = new AbortController();
    const reqSignal = c.req.raw.signal;
    return stream(
      c,
      async (s) => {
        s.onAbort(() => disconnected.abort(new Error('client disconnected')));
        const signal = AbortSignal.any([reqSignal, disconnected.signal]);
        await core.run(
          prepared,
          async (event) => {
            if (s.aborted || s.closed) throw new Error('client disconnected');
            await s.write(formatSseEvent(event));
          },
          signal,
        );
      },
      (err) => {
        log.error('SSE stream error', { error: err });
      },
    );
  });

  app.get('/v1/models', async (c) => {
    const ids = await core.listModels();
    return c.json({
      object: 'list',
      data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'agy-relay' })),
    });
  });

  app.get('/relay/usage', async (c) => {
    try {
      return c.json({ object: 'relay.usage', usage: await core.usage() });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn('agy usage failed', { error: message });
      return c.json(errorBody('agy_failed', message, 'server_error'), 502);
    }
  });

  app.notFound((c) => c.json(errorBody('not_found', `no route for ${c.req.method} ${c.req.path}`), 404));
  app.onError((err, c) => {
    log.error('unhandled error', { error: err });
    return c.json(errorBody('internal', 'agy-relay internal error', 'server_error'), 500);
  });
  return app;
}

async function readJson(c: Context, maxBytes: number): Promise<unknown> {
  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > maxBytes) {
    return c.json(errorBody('bad_request', `request body larger than ${maxBytes} bytes`), 413);
  }
  let text: string;
  try {
    const buf = await c.req.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      return c.json(errorBody('bad_request', `request body larger than ${maxBytes} bytes`), 413);
    }
    text = new TextDecoder().decode(buf);
  } catch {
    return c.json(errorBody('bad_request', 'could not read the request body'), 400);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return c.json(errorBody('bad_request', 'request body is not valid JSON'), 400);
  }
}
