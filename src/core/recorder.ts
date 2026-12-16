/**
 * Hook for record/replay (T14). relay-core calls these for each request; ops provides the file-based
 * implementation. Every call is wrapped by core, so a failing recorder never breaks a request.
 */
import type { AgyEvent, AgyResult, ResponsesStreamEvent } from '../types/index.js';
import type { PreparedRequest, RunOutcome } from './relay.js';

export interface TurnRecorder {
  /** The rendered prompt of attempt `n` (1-based). */
  prompt(n: number, text: string): void;
  agyEvent(n: number, event: AgyEvent): void;
  result(n: number, result: AgyResult): void;
  /** Every SSE event sent to Codex, keepalives included. */
  sse(event: ResponsesStreamEvent): void;
  finish(outcome: RunOutcome): void;
}

export interface Recorder {
  begin(prepared: PreparedRequest): TurnRecorder;
}

const noopTurn: TurnRecorder = {
  prompt() {},
  agyEvent() {},
  result() {},
  sse() {},
  finish() {},
};

export const noopRecorder: Recorder = { begin: () => noopTurn };
