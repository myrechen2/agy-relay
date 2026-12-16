/**
 * M10 http-api: POST /v1/responses (SSE), GET /v1/models, GET /relay/usage, Bearer auth, disconnect -> abort.
 *
 * Task: T10 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §2, §6.7.
 * Depends on relay-core (M9) and, for wiring the default backend, on backend (M5) and guard (M6).
 */
export { createApp, checkBearer } from './app.js';
export type { AppOptions } from './app.js';
export { listen, startServer, defaultBackend } from './server.js';
export type { RunningServer, ServerOptions } from './server.js';
