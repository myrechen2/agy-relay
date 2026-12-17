import type { RelayConfig } from '../types/index.js';

export interface SnippetOptions {
  /** Model name Codex should send; defaults to the first alias in config.models. */
  model?: string;
  /** Include the key and the commands that set it for Codex. */
  apiKey?: string;
  platform?: NodeJS.Platform;
}

function tomlString(s: string): string {
  return JSON.stringify(s); // JSON string escapes are valid TOML basic-string escapes
}

/**
 * The relay caps a prompt at 180,000 bytes (agy truncates above ~190 KB). Codex sees agy's input tokens
 * (~11k of agy's own system prompt plus ours), so let it compact well before the relay has to cut.
 */
export const CODEX_CONTEXT_WINDOW = 64_000;
export const CODEX_AUTO_COMPACT_TOKEN_LIMIT = 50_000;

/** The relay's provider id in the Codex config (`model_provider = "agyrelay"`). */
export const CODEX_PROVIDER_ID = 'agyrelay';

export interface CodexConfigParts {
  /** The model name Codex will send (config.toml `model`). */
  model: string;
  /** Top-level `key = value` lines (must come before any table in config.toml). */
  topLevel: string[];
  /** The `[model_providers.agyrelay]` table, header included. */
  provider: string[];
}

/** The settings from design §2.1, filled in from the effective config. */
export function codexConfigParts(config: RelayConfig, model?: string): CodexConfigParts {
  const host = config.listen.host === '::1' ? '[::1]' : config.listen.host;
  // "*" is the relay's catch-all entry, not a name Codex should send; its agy model id is a good default.
  const name =
    model ??
    Object.keys(config.models).find((k) => k !== '*') ??
    config.models['*']?.agyModel ??
    'gemini-4-hydrogen-medium';
  return {
    model: name,
    topLevel: [
      `model = ${tomlString(name)}`,
      `model_provider = "${CODEX_PROVIDER_ID}"`,
      `model_context_window = ${CODEX_CONTEXT_WINDOW}`,
      `model_auto_compact_token_limit = ${CODEX_AUTO_COMPACT_TOKEN_LIMIT}`,
    ],
    provider: [
      `[model_providers.${CODEX_PROVIDER_ID}]`,
      'name = "agy relay"',
      `base_url = ${tomlString(`http://${host}:${config.listen.port}/v1`)}`,
      `env_key = ${tomlString(config.apiKeyEnv)}`,
      'wire_api = "responses"',
      `stream_idle_timeout_ms = ${Math.max(config.agy.timeoutMs, 300_000)}`,
      'request_max_retries = 2',
      'stream_max_retries = 2',
    ],
  };
}

/** The ~/.codex/config.toml block from design §2.1, filled in from the effective config. */
export function codexConfigSnippet(config: RelayConfig, o: SnippetOptions = {}): string {
  const parts = codexConfigParts(config, o.model);
  const lines = [
    '# Add to %USERPROFILE%\\.codex\\config.toml (user-level; project .codex/config.toml ignores providers)',
    ...parts.topLevel,
    '',
    ...parts.provider,
  ];
  if (o.apiKey) {
    const win = (o.platform ?? process.platform) === 'win32';
    lines.push(
      '',
      `# Codex reads the key from ${config.apiKeyEnv}. Set it once, then open a new terminal:`,
      win ? `#   setx ${config.apiKeyEnv} "${o.apiKey}"` : `#   export ${config.apiKeyEnv}='${o.apiKey}'`,
    );
  }
  return lines.join('\n') + '\n';
}
