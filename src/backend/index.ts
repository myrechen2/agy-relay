/**
 * M5 agy-backend: OneShotBackend (spawn agy, stdin stream-json, NDJSON events, timeout/abort, kill process tree)
 * and AcpBackend (T17, experimental: one long-lived `agy acp` process, one ACP session per request).
 *
 * Task: T6 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §4, §6.10, ADR-001.
 */
export { OneShotBackend, parseModelList, AUTH_PROMPT, AUTH_REQUIRED_MESSAGE } from './oneshot.js';
export type { OneShotBackendOptions } from './oneshot.js';
export { AcpBackend, ACP_PROTOCOL_VERSION, planModel } from './acp.js';
export type { AcpBackendOptions, ModelPlan } from './acp.js';
export { JsonRpcPeer, RpcError, ACP_AUTH_REQUIRED, RPC_METHOD_NOT_FOUND } from './jsonrpc.js';
export { buildRunArgs, assertSafeArgs, slashSafe, stdinLineFor } from './args.js';
export { parseAgyLine, toAgyResult } from './events.js';
export { LineSplitter, DEFAULT_MAX_LINE_CHARS } from './ndjson.js';
export type { LineOverflow, SplitItem } from './ndjson.js';
