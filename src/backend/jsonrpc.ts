/**
 * Minimal JSON-RPC 2.0 peer over newline-delimited JSON, as ACP uses on stdio (one message per line).
 * Both sides send requests: the relay calls session/new and session/prompt, agy calls
 * session/request_permission. No batching (ACP does not use it).
 */
import type { Readable, Writable } from 'node:stream';
import { DEFAULT_MAX_LINE_CHARS, LineSplitter } from './ndjson.js';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** JSON-RPC error codes used here (JSON-RPC 2.0 and ACP). */
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INTERNAL_ERROR = -32603;
/** ACP: the agent needs authentication before it can create a session. */
export const ACP_AUTH_REQUIRED = -32000;

/** An error response from the other side, or one to send back. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface RpcHandlers {
  /** A request from the other side. Return the result or throw (an RpcError keeps its code). */
  onRequest(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  /** A line that is not a JSON-RPC message, or a response to an unknown id. */
  onStray?(raw: unknown): void;
}

interface Pending {
  method: string;
  resolve(v: unknown): void;
  reject(e: unknown): void;
}

export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closedError: Error | undefined;
  private readonly splitter: LineSplitter;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly handlers: RpcHandlers,
    maxLineChars = DEFAULT_MAX_LINE_CHARS,
  ) {
    this.splitter = new LineSplitter(maxLineChars);
    input.on('data', (c: Buffer) => this.receive(this.splitter.push(c)));
    input.on('end', () => this.receive(this.splitter.end()));
    // The process may die before reading what we wrote; its exit is reported elsewhere.
    output.on('error', () => {});
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closedError) this.send({ jsonrpc: '2.0', method, params });
  }

  /** Rejects every pending request with `error`; later calls reject at once. */
  close(error: Error): void {
    this.closedError ??= error;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(this.closedError);
    }
  }

  private send(msg: Obj): void {
    this.output.write(JSON.stringify(msg) + '\n', 'utf8');
  }

  private receive(items: ReturnType<LineSplitter['push']>): void {
    for (const item of items) {
      if (typeof item !== 'string') {
        this.handlers.onStray?.({ error: 'line_too_long', chars: item.overflowChars });
        continue;
      }
      const line = item.trim();
      if (line === '') continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        this.handlers.onStray?.(line);
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: unknown): void {
    if (!isObj(msg)) {
      this.handlers.onStray?.(msg);
      return;
    }
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';
    if (typeof msg.method === 'string') {
      if (hasId) void this.answer(msg.id as number | string, msg.method, msg.params);
      else this.handlers.onNotification(msg.method, msg.params);
      return;
    }
    if (!hasId) {
      this.handlers.onStray?.(msg);
      return;
    }
    const p = this.pending.get(msg.id as number);
    if (!p) {
      this.handlers.onStray?.(msg);
      return;
    }
    this.pending.delete(msg.id as number);
    if (isObj(msg.error)) {
      const code = typeof msg.error.code === 'number' ? msg.error.code : RPC_INTERNAL_ERROR;
      const message = typeof msg.error.message === 'string' ? msg.error.message : `${p.method} failed`;
      p.reject(new RpcError(code, message, msg.error.data));
    } else {
      p.resolve(msg.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      if (!this.closedError) this.send({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : RPC_INTERNAL_ERROR;
      const message = err instanceof Error ? err.message : String(err);
      if (!this.closedError) this.send({ jsonrpc: '2.0', id, error: { code, message } });
    }
  }
}
