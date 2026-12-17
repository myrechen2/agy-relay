/**
 * The subset of the OpenAI Responses API wire format that Codex CLI 0.178.0 actually uses.
 * Source of truth: docs/fixtures/codex-0.178/*.json and docs/02-technical-design.md §2.
 * Fields we never read are typed loosely on purpose; unknown fields must be tolerated.
 */
import type { JSONSchema } from './json-schema.js';

// ---------- request ----------

export interface ResponsesRequest {
  model: string;
  stream?: boolean;
  instructions?: string | null;
  input: ResponsesInputItem[];
  tools?: ResponsesTool[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  reasoning?: { effort?: string | null; summary?: string | null } | null;
  store?: boolean;
  include?: string[];
  prompt_cache_key?: string;
  client_metadata?: Record<string, unknown>;
  [extra: string]: unknown;
}

export type ResponsesInputItem =
  ResponsesMessageItem | ResponsesFunctionCallItem | ResponsesFunctionCallOutputItem | ResponsesUnknownItem;

export interface ResponsesMessageItem {
  type: 'message';
  id?: string;
  role: 'developer' | 'system' | 'user' | 'assistant';
  content: ResponsesContentPart[] | string;
}

export interface ResponsesFunctionCallItem {
  type: 'function_call';
  id?: string;
  call_id: string;
  name: string;
  /** JSON-encoded arguments. */
  arguments: string;
  namespace?: string;
}

export interface ResponsesFunctionCallOutputItem {
  type: 'function_call_output';
  id?: string;
  call_id: string;
  /** A plain string, or content parts (view_image returns an input_image part). */
  output: string | ResponsesContentPart[];
}

/** reasoning, custom_tool_call, etc. The codec ignores these and logs them. */
export interface ResponsesUnknownItem {
  type: string;
  [extra: string]: unknown;
}

export type ResponsesContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'output_text'; text: string; annotations?: unknown[] }
  | { type: 'input_image'; image_url: string; detail?: string }
  | { type: string; [extra: string]: unknown };

export type ResponsesTool = ResponsesFunctionTool | ResponsesNamespaceTool | ResponsesOtherTool;

export interface ResponsesFunctionTool {
  type: 'function';
  name: string;
  description?: string;
  strict?: boolean;
  parameters?: JSONSchema;
}

export interface ResponsesNamespaceTool {
  type: 'namespace';
  name: string;
  description?: string;
  tools: ResponsesFunctionTool[];
}

/** web_search and other server-side tools the relay cannot execute. */
export interface ResponsesOtherTool {
  type: string;
  [extra: string]: unknown;
}

// ---------- output items ----------

export interface OutputMessageItem {
  type: 'message';
  id: string;
  role: 'assistant';
  status?: 'in_progress' | 'completed';
  content: { type: 'output_text'; text: string; annotations?: unknown[] }[];
}

export interface OutputFunctionCallItem {
  type: 'function_call';
  id: string;
  call_id: string;
  /** For a tool inside a `namespace` tool, its own name (e.g. `js`), with the namespace in `namespace`. */
  name: string;
  /**
   * Set for a namespaced tool (e.g. `mcp__node_repl`). Codex 0.178 rejects the flattened `ns.fn` name
   * ("unsupported call") and routes the call by `namespace` + `name`, as it sends them back in `input`.
   */
  namespace?: string;
  arguments: string;
  status?: 'in_progress' | 'completed';
}

export type OutputItem = OutputMessageItem | OutputFunctionCallItem;

export interface ResponsesUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

// ---------- SSE events the relay emits (verified against Codex 0.178.0) ----------

export interface ResponseRef {
  id: string;
  status?: 'in_progress' | 'completed' | 'failed';
  usage?: ResponsesUsage;
  error?: ResponsesError;
}

/**
 * error.code drives what Codex shows: `rate_limit_exceeded` shows our message,
 * `insufficient_quota` shows a fixed text, anything else reads as a dropped stream and is retried.
 */
export interface ResponsesError {
  code: 'rate_limit_exceeded' | 'insufficient_quota' | 'server_error' | 'invalid_request' | string;
  message: string;
}

export type ResponsesStreamEvent =
  | { type: 'response.created'; response: ResponseRef }
  /** Also used as keepalive: SSE comments do not reset Codex's idle timer, this event does. */
  | { type: 'response.in_progress'; response: ResponseRef }
  | { type: 'response.output_item.added'; output_index: number; item: OutputItem }
  | {
      type: 'response.output_text.delta';
      item_id: string;
      output_index: number;
      content_index: number;
      delta: string;
    }
  | { type: 'response.output_item.done'; output_index: number; item: OutputItem }
  | { type: 'response.completed'; response: ResponseRef }
  | { type: 'response.failed'; response: ResponseRef };
