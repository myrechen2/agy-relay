/**
 * M9 relay-core: per-request pipeline, keepalive, retry loop, concurrency semaphore.
 *
 * Task: T9 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §5.
 * Depends on src/types, codec, prompt, contract and guard. The backend is injected (an AgyBackend).
 *
 *   const core = createRelayCore({ config, backend: new OneShotBackend({...}), logger });
 *   const prepared = core.prepare(body, headers);          // throws RelayError('bad_request') -> HTTP 400
 *   await core.run(prepared, (event) => write(sse(event)), abortSignal);
 */
export {
  createRelayCore,
  addUsage,
  deniedRepairNote,
  guardRepairNote,
  resolveModel,
  DEFAULT_MODEL_KEY,
} from './relay.js';
export type {
  CoreLogger,
  EventSender,
  PreparedRequest,
  RelayCore,
  RelayCoreOptions,
  RequestHeaders,
  RunOutcome,
} from './relay.js';
export { Semaphore } from './semaphore.js';
export { noopRecorder } from './recorder.js';
export type { Recorder, TurnRecorder } from './recorder.js';
