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

/** The ~/.codex/config.toml block from design §2.1, filled in from the effective config. */
export function codexConfigSnippet(config: RelayConfig, o: SnippetOptions = {}): string {
  const host = config.listen.host === '::1' ? '[::1]' : config.listen.host;
  // "*" is the relay's catch-all entry, not a name Codex should send.
  const model = o.model ?? Object.keys(config.models).find((k) => k !== '*') ?? 'gemini-4-hydrogen-medium';
  const lines = [
    '# Add to %USERPROFILE%\\.codex\\config.toml (user-level; project .codex/config.toml ignores providers)',
    `model = ${tomlString(model)}`,
    'model_provider = "agyrelay"',
    // The relay caps a prompt at 180,000 bytes (agy truncates above ~190 KB). Codex sees agy's input tokens
    // (~11k of agy's own system prompt plus ours), so let it compact well before the relay has to cut.
    'model_context_window = 64000',
    'model_auto_compact_token_limit = 50000',
    '',
    '[model_providers.agyrelay]',
    'name = "agy relay"',
    `base_url = ${tomlString(`http://${host}:${config.listen.port}/v1`)}`,
    `env_key = ${tomlString(config.apiKeyEnv)}`,
    'wire_api = "responses"',
    `stream_idle_timeout_ms = ${Math.max(config.agy.timeoutMs, 300_000)}`,
    'request_max_retries = 2',
    'stream_max_retries = 2',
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
