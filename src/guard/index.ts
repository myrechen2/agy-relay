/**
 * M6 guard: isolated working dir, --settings file, agy flags, auditing of tool use in the event stream.
 *
 * Task: T7 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §6.6, ADR-003.
 *
 * Typical use by relay-core:
 *   const guard = createGuard(config, { logger });
 *   const iso = await guard.prepare(req.sessionKey);
 *   const spec = { ...guard.runSpecFor(iso), prompt, timeoutMs, signal };
 *   backend.run(spec, (e) => { const v = guard.audit(e); ... });   // finally: iso.dispose()
 * The backend builds the isolation part of argv with guardArgs(spec) and checks the final argv with
 * assertSafeAgyArgs(argv).
 */
export { createGuard, MARKER_FILE, SETTINGS_FILE } from './guard.js';
export type { GuardLogger, GuardOptions, WorkspaceGuard } from './guard.js';
export { auditEvent, pathParams, isPlanArtifactWrite, DEFAULT_READ_ONLY_TOOLS } from './audit.js';
export type { AuditOptions } from './audit.js';
export { guardArgs, findForbiddenArgs, assertSafeAgyArgs } from './args.js';
export type { ArgProblem } from './args.js';
export { buildSettings, KNOWN_SETTINGS_KEYS } from './settings.js';
export { defaultWorkspaceRoot, sessionDirName, isInside, pathWarnings } from './paths.js';
export type { PlatformEnv } from './paths.js';
