/** agy backend contract (M5). See docs/02-technical-design.md §4 and docs/05-research-notes.md §2. */
import type { Effort } from './canonical.js';

export type AgyMode = 'plan' | 'default';

/** Which AgyBackend implementation the composition root builds (config `agy.backend`). */
export type AgyBackendKind = 'oneshot' | 'acp';

export interface AgyRunSpec {
  /** Sent on stdin as one stream-json line: {"event":"user","message":{"content": prompt}}. */
  prompt: string;
  /** Isolated working directory provided by the guard. Never the user's repository. */
  cwd: string;
  model?: string;
  effort?: Effort;
  mode: AgyMode;
  sandbox: boolean;
  /** --settings <file>. Only keys verified by the spike; unknown keys make agy exit 1. */
  settingsPath?: string;
  /** --json-schema <file>. Always a file path: inline JSON loses quotes on Windows shells. */
  jsonSchemaPath?: string;
  /** P2: --conversation <id>. */
  conversationId?: string;
  timeoutMs: number;
  /** Aborted when Codex disconnects; the backend must kill the whole agy process tree. */
  signal: AbortSignal;
}

export type AgyStepState = 'ACTIVE' | 'DONE' | 'ERROR';

export type AgyEvent =
  | {
      type: 'init';
      conversationId?: string;
      tools: string[];
      permissionMode: string;
      model?: string;
      raw: unknown;
    }
  | {
      type: 'step';
      stepIndex: number;
      state: AgyStepState | string;
      /** user_input | agent_response | tool | subagent | system_message | checkpoint | finish | unknown */
      stepType: string;
      toolName?: string;
      textDelta?: string;
      toolInfo?: AgyToolInfo;
      raw: unknown;
    }
  | { type: 'result'; result: AgyResult }
  | { type: 'stderr'; line: string }
  | { type: 'unknown'; raw: unknown };

export interface AgyToolInfo {
  name?: string;
  parameters?: unknown;
  output?: unknown;
  error?: { type?: string; message?: string };
}

export type AgyStatus =
  'SUCCESS' | 'ERROR' | 'CANCELED' | 'INTERRUPTED' | 'INVALID' | 'WAITING' | 'RUNNING' | (string & {});

export interface AgyUsage {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens: number;
}

export interface AgyResult {
  conversationId: string;
  status: AgyStatus;
  response: string;
  structuredOutput?: unknown;
  error?: string;
  deniedActions?: { action: string; display_name?: string }[];
  /** Conversation totals, not per turn. In one-shot mode each run is a new conversation. */
  usage?: AgyUsage;
  durationSeconds?: number;
  /** null when killed by a signal. */
  exitCode: number | null;
  /** Last few KB of stderr, for error messages. */
  stderrTail?: string;
  /** true if no `result` event arrived and the backend synthesised this object. */
  synthetic?: boolean;
}

export interface AgyBackend {
  run(spec: AgyRunSpec, onEvent: (e: AgyEvent) => void): Promise<AgyResult>;
  /** `agy models`. */
  listModels(): Promise<string[]>;
  /** `agy -p "/usage" --output-format json`; shape is not documented, kept raw. */
  usage(): Promise<unknown>;
}
