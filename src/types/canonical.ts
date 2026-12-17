/** Relay-internal, provider-neutral view of one Codex request. Produced by the codec (M2). */
import type { JSONSchema } from './json-schema.js';

export type Effort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface CanonicalRequest {
  /** prompt_cache_key ?? `session-id` header ?? random. */
  sessionKey: string;
  turnId?: string;
  /** Model name as sent by Codex; mapped to an agy model later. */
  model: string;
  effort?: Effort;
  /** developer/system messages and `instructions`, in order. */
  systemTexts: string[];
  turns: CanonicalItem[];
  /** Already filtered by the tool allowlist. */
  tools: ToolSpec[];
  allowParallel: boolean;
}

export type CanonicalItem =
  | { kind: 'user'; parts: ContentPart[] }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool_call'; callId: string; name: string; argumentsJson: string }
  | { kind: 'tool_result'; callId: string; parts: ContentPart[] };

export type ContentPart =
  { type: 'text'; text: string } | { type: 'image'; mime: string; dataBase64: string; detail?: string };

export interface ToolSpec {
  /**
   * Top-level function name; namespace tools are flattened to "ns.fn" (only the allowlisted ones, see
   * DEFAULT_TOOL_ALLOWLIST). Responses tool and namespace names cannot contain ".", so the first "." splits
   * a flattened name back into namespace and name.
   */
  name: string;
  description: string;
  /** Kept verbatim so the contract module can validate arguments against it. */
  parameters: JSONSchema;
}
