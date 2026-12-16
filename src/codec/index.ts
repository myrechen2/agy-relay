/**
 * M2 responses-codec: Responses request -> CanonicalRequest; ModelDecision -> Responses SSE events. Pure functions.
 *
 * Task: T3 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §2, §4.
 * Depends only on src/types.
 */
export { decodeResponsesRequest } from './decode.js';
export type { CodecWarning, DecodeOptions, DecodeResult } from './decode.js';
export {
  ResponseStream,
  encodeDecision,
  formatSseEvent,
  outputItems,
  randomIds,
  sequentialIds,
  toResponsesError,
  toResponsesUsage,
} from './encode.js';
export type { IdKind, IdSource, ResponseStreamOptions } from './encode.js';
