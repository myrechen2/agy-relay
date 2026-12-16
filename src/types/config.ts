/** Relay configuration (M11). See docs/02-technical-design.md §7. */
import type { AgyMode, AgyBackend, AgyBackendKind } from './agy.js';
import type { Effort } from './canonical.js';

export interface RelayConfig {
  listen: { host: string; port: number };
  /** Environment variable that holds the shared local key Codex sends as Bearer token. */
  apiKeyEnv: string;
  agy: {
    path: string;
    /**
     * How the relay talks to agy. 'oneshot' (default, ADR-001): one `agy` process per request, stream-json.
     * 'acp' (T17, experimental): one long-lived `agy acp` process, one ACP session per request.
     */
    backend: AgyBackendKind;
    mode: AgyMode;
    sandbox: boolean;
    timeoutMs: number;
    extraArgs: string[];
  };
  models: Record<string, { agyModel: string; effort?: Effort }>;
  tools: { allow: string[] };
  contract: { maxRetries: number; toolResultMaxBytes: number };
  guard: { onToolUse: 'warn' | 'abort' };
  concurrency: number;
  queueTimeoutMs: number;
  keepaliveMs: number;
  record: { enabled: boolean; dir: string };
  logPrompts: boolean;
  /** Root for isolated agy working dirs; defaults to %LOCALAPPDATA%\agy-relay\ws or ~/.cache/agy-relay/ws. */
  workspaceRoot?: string;
}

export const DEFAULT_TOOL_ALLOWLIST: readonly string[] = [
  'exec_command',
  'write_stdin',
  'view_image',
  'update_plan',
];

export const DEFAULT_CONFIG: RelayConfig = {
  listen: { host: '127.0.0.1', port: 8787 },
  apiKeyEnv: 'AGY_RELAY_KEY',
  agy: { path: 'agy', backend: 'oneshot', mode: 'plan', sandbox: true, timeoutMs: 600_000, extraArgs: [] },
  models: {},
  tools: { allow: [...DEFAULT_TOOL_ALLOWLIST] },
  contract: { maxRetries: 1, toolResultMaxBytes: 32_768 },
  guard: { onToolUse: 'warn' },
  concurrency: 1,
  queueTimeoutMs: 120_000,
  keepaliveMs: 10_000,
  record: { enabled: false, dir: './recordings' },
  logPrompts: false,
};

/** Everything relay-core needs, injected so each module can be tested alone. */
export interface RelayDeps {
  config: RelayConfig;
  backend: AgyBackend;
}
