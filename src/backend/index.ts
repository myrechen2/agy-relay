/**
 * M5 agy-backend: OneShotBackend (spawn agy, stdin stream-json, NDJSON events, timeout/abort, kill process tree).
 *
 * Task: T6 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §4, §6.10, ADR-001.
 */
export { OneShotBackend, parseModelList, AUTH_PROMPT, AUTH_REQUIRED_MESSAGE } from './oneshot.js';
export type { OneShotBackendOptions } from './oneshot.js';
export { buildRunArgs, assertSafeArgs, stdinLineFor } from './args.js';
export { parseAgyLine, toAgyResult } from './events.js';
export { LineSplitter, DEFAULT_MAX_LINE_CHARS } from './ndjson.js';
export type { LineOverflow, SplitItem } from './ndjson.js';
