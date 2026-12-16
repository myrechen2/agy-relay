/** Tool-call JSON contract (M4). See docs/02-technical-design.md §6.2. */
import type { AgyResult } from './agy.js';
import type { ToolSpec } from './canonical.js';
import type { ModelDecision } from './decision.js';

export type ContractFailureKind =
  /** agy finished but output was unusable: worth retrying with a repair note. */
  | 'invalid_output'
  /** agy reported ERROR in a way a retry may fix (e.g. transient). */
  | 'agy_error_retryable'
  /** Quota, auth, unknown model: do not retry. */
  | 'agy_error_fatal';

export type ContractParseResult =
  { ok: true; decision: ModelDecision } | { ok: false; kind: ContractFailureKind; error: string };

export interface ContractParser {
  parse(result: AgyResult, tools: ToolSpec[]): ContractParseResult;
  /** Appended to the prompt on retry, e.g. "exec_command is missing required field cmd". */
  repairNote(error: string): string;
}

/** The JSON shape agy is asked to produce via --json-schema. */
export interface ContractOutput {
  message: string;
  tool_calls: { name: string; arguments_json: string }[];
}
