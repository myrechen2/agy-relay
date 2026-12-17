/**
 * ModelDecision -> Responses SSE events (docs/02 §2.3, verified against Codex 0.178.0 in docs/03 §1).
 *
 * Event order for one response:
 *   response.created, response.in_progress (keepalive, repeatable), then per output item
 *   output_item.added [, output_text.delta] , output_item.done, and finally response.completed or response.failed.
 *
 * The codec only builds events. Timing (when to send keepalives) belongs to relay-core and writing to http-api.
 * IDs are generated through an injectable `IdSource` so tests can snapshot the output.
 */
import { randomUUID } from 'node:crypto';
import { RelayError, responsesErrorCodeFor } from '../types/index.js';
import type {
  AgyUsage,
  ModelDecision,
  OutputFunctionCallItem,
  OutputItem,
  OutputMessageItem,
  RelayErrorCode,
  ResponseRef,
  ResponsesError,
  ResponsesStreamEvent,
  ResponsesUsage,
} from '../types/index.js';

export type IdKind = 'resp' | 'msg' | 'fc' | 'call';

/** Returns a new unique id with the given prefix kind, e.g. `call_3f2a…`. */
export type IdSource = (kind: IdKind) => string;

export const randomIds: IdSource = (kind) => `${kind}_${randomUUID().replace(/-/g, '')}`;

/** Deterministic ids for tests: `resp_1`, `msg_2`, `call_3`, … */
export function sequentialIds(): IdSource {
  let n = 0;
  return (kind) => `${kind}_${++n}`;
}

export interface ResponseStreamOptions {
  ids?: IdSource;
  /** Reuse an id, e.g. one the http layer already logged. Default: a new `resp_…`. */
  responseId?: string;
}

/**
 * Builds the events of one streamed response. Keeps the output index across `decision()` calls and refuses to
 * emit anything after the response has completed or failed.
 */
export class ResponseStream {
  readonly responseId: string;
  private readonly ids: IdSource;
  private outputIndex = 0;
  private finished = false;

  constructor(opts: ResponseStreamOptions = {}) {
    this.ids = opts.ids ?? randomIds;
    this.responseId = opts.responseId ?? this.ids('resp');
  }

  get isFinished(): boolean {
    return this.finished;
  }

  created(): ResponsesStreamEvent {
    this.assertOpen();
    return { type: 'response.created', response: this.ref('in_progress') };
  }

  /** Keepalive. Codex resets its idle timer on this event; SSE comments do not reset it. */
  inProgress(): ResponsesStreamEvent {
    this.assertOpen();
    return { type: 'response.in_progress', response: this.ref('in_progress') };
  }

  /**
   * Output items for one decision: the message first (when it has text, or when there is nothing else, so the
   * turn always produces an item), then one function_call per tool call with a fresh `call_id`.
   */
  decision(decision: ModelDecision): ResponsesStreamEvent[] {
    this.assertOpen();
    const events: ResponsesStreamEvent[] = [];
    if (decision.message !== '' || decision.toolCalls.length === 0) {
      events.push(...this.message(decision.message));
    }
    for (const call of decision.toolCalls) {
      events.push(...this.functionCall(call.name, call.argumentsJson));
    }
    return events;
  }

  /** One assistant message item, with the whole text in a single delta (docs/02 §6.7: no token streaming in MVP). */
  message(text: string): ResponsesStreamEvent[] {
    this.assertOpen();
    const output_index = this.outputIndex++;
    const id = this.ids('msg');
    const added: OutputMessageItem = {
      type: 'message',
      id,
      role: 'assistant',
      status: 'in_progress',
      content: [],
    };
    const done: OutputMessageItem = {
      type: 'message',
      id,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    };
    const events: ResponsesStreamEvent[] = [
      { type: 'response.output_item.added', output_index, item: added },
    ];
    if (text !== '') {
      events.push({
        type: 'response.output_text.delta',
        item_id: id,
        output_index,
        content_index: 0,
        delta: text,
      });
    }
    events.push({ type: 'response.output_item.done', output_index, item: done });
    return events;
  }

  /**
   * One function_call item. A flattened namespace tool name "ns.fn" goes out as `name: "fn", namespace: "ns"`:
   * Codex 0.178 rejects the flattened name as an unsupported call (docs/02 §2.3). Tool and namespace names
   * cannot contain ".", so the first "." is the split.
   */
  functionCall(name: string, argumentsJson: string): ResponsesStreamEvent[] {
    this.assertOpen();
    const output_index = this.outputIndex++;
    const dot = name.indexOf('.');
    const base = {
      type: 'function_call' as const,
      id: this.ids('fc'),
      call_id: this.ids('call'),
      ...(dot > 0 && dot < name.length - 1
        ? { name: name.slice(dot + 1), namespace: name.slice(0, dot) }
        : { name }),
    };
    const added: OutputFunctionCallItem = { ...base, arguments: '', status: 'in_progress' };
    const done: OutputFunctionCallItem = { ...base, arguments: argumentsJson, status: 'completed' };
    return [
      { type: 'response.output_item.added', output_index, item: added },
      { type: 'response.output_item.done', output_index, item: done },
    ];
  }

  completed(usage?: ResponsesUsage): ResponsesStreamEvent {
    this.assertOpen();
    this.finished = true;
    const response = this.ref('completed');
    if (usage) response.usage = usage;
    return { type: 'response.completed', response };
  }

  /**
   * Terminal error. `rate_limit_exceeded` makes Codex show our message (used for quota); other codes read as a
   * dropped stream and Codex retries (docs/03 §1 V7).
   */
  failed(error: RelayError | { code: RelayErrorCode; message: string }): ResponsesStreamEvent {
    this.assertOpen();
    this.finished = true;
    const response = this.ref('failed');
    response.error = toResponsesError(error);
    return { type: 'response.failed', response };
  }

  private ref(status: ResponseRef['status']): ResponseRef {
    return { id: this.responseId, status };
  }

  private assertOpen(): void {
    if (this.finished) throw new RelayError('internal', `response ${this.responseId} already finished`);
  }
}

export function toResponsesError(
  error: RelayError | { code: RelayErrorCode; message: string },
): ResponsesError {
  return { code: responsesErrorCodeFor(error.code), message: error.message };
}

/** agy usage (conversation totals; per request in one-shot mode) -> Responses usage. */
export function toResponsesUsage(usage: AgyUsage): ResponsesUsage {
  const out: ResponsesUsage = {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
  };
  if (usage.cache_read_tokens !== undefined)
    out.input_tokens_details = { cached_tokens: usage.cache_read_tokens };
  if (usage.thinking_tokens !== undefined)
    out.output_tokens_details = { reasoning_tokens: usage.thinking_tokens };
  return out;
}

/** The complete event list for a finished decision: created, items, completed. Keepalives are the caller's job. */
export function encodeDecision(
  decision: ModelDecision,
  opts: ResponseStreamOptions & { usage?: ResponsesUsage } = {},
): ResponsesStreamEvent[] {
  const stream = new ResponseStream(opts);
  return [stream.created(), ...stream.decision(decision), stream.completed(opts.usage)];
}

/** Serialize one event as an SSE frame. JSON.stringify never emits raw newlines, so one `data:` line suffices. */
export function formatSseEvent(event: ResponsesStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Items the decision produced, as they appear in `output_item.done` events. Handy for logs and tests. */
export function outputItems(events: readonly ResponsesStreamEvent[]): OutputItem[] {
  return events.flatMap((e) => (e.type === 'response.output_item.done' ? [e.item] : []));
}
