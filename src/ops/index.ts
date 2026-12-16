/**
 * M11 ops: config loading, redacted logging, the shared relay key, the Codex config snippet and the
 * CLI, and record mode (T14).
 *
 * Task: T8 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §7, §6.11.
 */
export { loadConfig, mergeConfig, validateConfig, ConfigError, CONFIG_FILE_NAME } from './config.js';
export type { LoadConfigOptions, LoadedConfig } from './config.js';
export { createLogger, redact, promptDigest, REDACTED } from './logger.js';
export type { Logger, LoggerOptions, LogLevel, LogFields, RedactOptions } from './logger.js';
export { resolveApiKey, generateKey, KEY_FILE_NAME } from './key.js';
export type { ApiKey } from './key.js';
export { codexConfigSnippet } from './snippet.js';
export type { SnippetOptions } from './snippet.js';
export { defaultStateDir, currentHostEnv } from './paths.js';
export type { HostEnv } from './paths.js';
export { runCli, USAGE } from './run.js';
export { createFileRecorder, readRecording, agyEventToLine, resultToWire } from './record.js';
export type {
  FileRecorder,
  FileRecorderOptions,
  FileTurnRecorder,
  RecordedRequestInfo,
  Recording,
} from './record.js';
export type { CliIo, ServeContext } from './run.js';
