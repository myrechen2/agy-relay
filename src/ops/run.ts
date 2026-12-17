import { parseArgs } from 'node:util';
import type { RelayConfig } from '../types/index.js';
import { ConfigError, loadConfig } from './config.js';
import { resolveApiKey, type ApiKey } from './key.js';
import { createLogger, type Logger, type LogLevel } from './logger.js';
import { currentHostEnv, defaultStateDir, type HostEnv } from './paths.js';
import { buildModelCatalog, KNOWN_AGY_MODELS } from './codex-catalog.js';
import { codexRestore, codexUse, defaultCodexHome } from './codex-switch.js';
import { codexConfigParts, codexConfigSnippet } from './snippet.js';

export interface ServeContext {
  config: RelayConfig;
  apiKey: string;
  logger: Logger;
  /** Called once the port is bound, with the Codex base URL (e.g. http://127.0.0.1:8787/v1). */
  onListening?: (url: string) => void;
}

export interface CliIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  host?: HostEnv;
  version?: string;
  /**
   * Saves a user-level environment variable for new terminals (Windows: setx). Used by codex-use so Codex
   * finds the relay key; when missing, codex-use prints the command instead.
   */
  setUserEnv?: (name: string, value: string) => void;
  /** `agy models` (src/cli.ts wires the backend's listModels). codex-use falls back to a built-in list. */
  listAgyModels?: (config: RelayConfig) => Promise<string[]>;
  /** Starts the HTTP server (src/cli.ts passes the http module's startServer). Resolves when it stops. */
  startServer?: (ctx: ServeContext) => Promise<void>;
}

export const USAGE = `Usage: agy-relay <command> [options]

Commands:
  serve          Start the relay (default). Prints the Codex config on first run.
  codex-config   Print the ~/.codex/config.toml block, including the key.
  codex-use      Switch the user's Codex config to the relay (backs up config.toml, keeps MCP servers,
                 trust settings and other providers) and save the key in AGY_RELAY_KEY on Windows.
  codex-restore  Undo codex-use: remove the relay settings and put back the previous model/provider.
  config         Print the effective configuration as JSON.
  help           Show this help.

Options:
  --config <file>     Config file (default: ./agy-relay.config.json, then <state dir>/config.json)
  --host <host>       Listen address (loopback only)
  --port <port>       Listen port
  --agy <path>        Path to agy / agy.exe
  --backend <kind>    oneshot (default) | acp (experimental: one long-lived \`agy acp\` process)
  --model <name>      Model name to put in the Codex config (codex-config, codex-use)
  --codex-home <dir>  Codex config directory for codex-use/codex-restore (default: $CODEX_HOME or ~/.codex)
  --log-level <lvl>   debug | info | warn | error (default info)
  -q, --quiet         Print only warnings and errors (same as --log-level warn), plus one line once
                      the relay is listening. Use --log-level error for errors only.
  --log-prompts       Log prompt text (off by default; otherwise only length and hash)
  --record            Record every request (prompts, agy events, SSE) to disk (config record.dir)
  --record-dir <dir>  Where to record (implies --record; default ./recordings)
  -v, --version       Print the version
`;

const COMMANDS = ['serve', 'codex-config', 'codex-use', 'codex-restore', 'config', 'help'] as const;
type Command = (typeof COMMANDS)[number];

/** Runs the CLI and returns the process exit code. Never calls process.exit. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string' },
        host: { type: 'string' },
        port: { type: 'string' },
        agy: { type: 'string' },
        backend: { type: 'string' },
        model: { type: 'string' },
        'codex-home': { type: 'string' },
        'log-level': { type: 'string' },
        quiet: { type: 'boolean', short: 'q' },
        'log-prompts': { type: 'boolean' },
        record: { type: 'boolean' },
        'record-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (e) {
    io.stderr(`agy-relay: ${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    io.stdout(`${io.version ?? '0.0.0'}\n`);
    return 0;
  }
  const command = (positionals[0] ?? 'serve') as Command;
  if (values.help || command === 'help') {
    io.stdout(USAGE);
    return 0;
  }
  if (!COMMANDS.includes(command) || positionals.length > 1) {
    io.stderr(`agy-relay: unknown command: ${positionals.join(' ')}\n\n${USAGE}`);
    return 2;
  }
  // An explicit --log-level wins over --quiet.
  const level = (values['log-level'] ?? (values.quiet ? 'warn' : 'info')) as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(level)) {
    io.stderr(`agy-relay: --log-level must be debug, info, warn or error\n`);
    return 2;
  }

  const overrides: Record<string, unknown> = {};
  if (values.host !== undefined || values.port !== undefined) {
    overrides.listen = {
      ...(values.host !== undefined ? { host: values.host } : {}),
      ...(values.port !== undefined ? { port: Number(values.port) } : {}),
    };
  }
  if (values.agy !== undefined || values.backend !== undefined) {
    overrides.agy = {
      ...(values.agy !== undefined ? { path: values.agy } : {}),
      // Validated with the rest of the config (agy.backend).
      ...(values.backend !== undefined ? { backend: values.backend as RelayConfig['agy']['backend'] } : {}),
    };
  }
  if (values['log-prompts']) overrides.logPrompts = true;
  if (values.record || values['record-dir'] !== undefined) {
    overrides.record = {
      enabled: true,
      ...(values['record-dir'] !== undefined ? { dir: values['record-dir'] } : {}),
    };
  }

  const host = io.host ?? { ...currentHostEnv(), env: io.env };
  const stateDir = defaultStateDir(host);
  const codexHome = values['codex-home'] ?? defaultCodexHome(host.env, host.homedir, host.platform);

  if (command === 'codex-restore') return runCodexRestore(codexHome, io);
  let config: RelayConfig;
  let source: string | undefined;
  try {
    ({ config, source } = loadConfig({
      cwd: io.cwd,
      env: io.env,
      stateDir,
      overrides,
      ...(values.config !== undefined ? { file: values.config } : {}),
    }));
  } catch (e) {
    io.stderr(`agy-relay: ${e instanceof ConfigError ? e.message : (e as Error).message}\n`);
    return 2;
  }

  if (command === 'config') {
    io.stdout(JSON.stringify(config, null, 2) + '\n');
    return 0;
  }

  let key: ApiKey;
  try {
    key = resolveApiKey(config, io.env, stateDir);
  } catch (e) {
    io.stderr(`agy-relay: ${(e as Error).message}\n`);
    return 2;
  }
  const snippet = (withKey: boolean) =>
    codexConfigSnippet(config, {
      platform: host.platform,
      ...(values.model !== undefined ? { model: values.model } : {}),
      ...(withKey && key.source !== 'env' ? { apiKey: key.key } : {}),
    });

  if (command === 'codex-config') {
    io.stdout(snippet(true));
    return 0;
  }
  if (command === 'codex-use') {
    return await runCodexUse(codexHome, config, key, values.model, host.platform, io);
  }

  // serve
  const logger = createLogger({
    level,
    logPrompts: config.logPrompts,
    secrets: [key.key],
    sink: (line) => io.stderr(line + '\n'),
  });
  if (key.source === 'generated') {
    io.stdout(`First run: generated a relay key in ${key.path}. Configure Codex with:\n\n${snippet(true)}\n`);
  }
  logger.info('agy-relay starting', {
    configFile: source ?? null,
    listen: `${config.listen.host}:${config.listen.port}`,
    keySource: key.source,
    agyPath: config.agy.path,
    backend: config.agy.backend,
    mode: config.agy.mode,
    logPrompts: config.logPrompts,
  });
  if (!io.startServer) {
    logger.error('no HTTP server was wired in (startServer missing); nothing to serve');
    return 1;
  }
  try {
    // The info-level "listening" line is filtered out above info, so say once that the relay is up.
    const quietStart =
      level === 'warn' || level === 'error'
        ? {
            onListening: (url: string) =>
              io.stdout(
                `agy-relay listening on ${url} (log level ${level}: only ${level === 'warn' ? 'warnings and errors' : 'errors'} are printed)\n`,
              ),
          }
        : {};
    await io.startServer({ config, apiKey: key.key, logger, ...quietStart });
    return 0;
  } catch (e) {
    logger.error('relay stopped with an error', { error: e });
    return 1;
  }
}

/** agy's model ids for the Codex catalog: `agy models` when it answers, else the built-in agy 1.5.32 list. */
async function agyModelIds(
  config: RelayConfig,
  io: CliIo,
): Promise<{ ids: readonly string[]; note: string }> {
  if (io.listAgyModels) {
    io.stdout('Asking agy for its models (agy models)...\n');
    try {
      const ids = (await io.listAgyModels(config)).filter((id) => /-(low|medium|high|xhigh)$/.test(id));
      if (ids.length > 0) return { ids, note: `${ids.length} models from agy models` };
      return {
        ids: KNOWN_AGY_MODELS,
        note: 'agy models listed nothing usable; using the built-in agy 1.5.32 list',
      };
    } catch (e) {
      return {
        ids: KNOWN_AGY_MODELS,
        note: `agy models failed (${(e as Error).message}); using the built-in agy 1.5.32 list`,
      };
    }
  }
  return { ids: KNOWN_AGY_MODELS, note: 'built-in agy 1.5.32 list' };
}

async function runCodexUse(
  codexHome: string,
  config: RelayConfig,
  key: ApiKey,
  model: string | undefined,
  platform: NodeJS.Platform,
  io: CliIo,
): Promise<number> {
  const parts = codexConfigParts(config, model);
  const models = await agyModelIds(config, io);
  const catalog = buildModelCatalog(models.ids, parts.model);
  let result;
  try {
    result = codexUse(codexHome, parts, catalog);
  } catch (e) {
    io.stderr(`agy-relay: ${(e as Error).message}\n`);
    return 1;
  }
  const { paths } = result;
  const lines = [
    `Codex now uses agy-relay: model ${parts.model}, http://${config.listen.host}:${config.listen.port}/v1`,
    `  config: ${paths.config}`,
    `  models: ${paths.catalog} (${catalog.models.map((m) => m.display_name).join(', ')}; ${models.note})`,
    result.savedOriginal
      ? `  backup: ${paths.original} (your config before the switch)`
      : `  backup: ${paths.original} (kept from the first switch)`,
  ];
  for (const w of result.warnings) lines.push(`  warning: ${w}`);
  lines.push('');

  const env = config.apiKeyEnv;
  const win = platform === 'win32';
  if (key.source === 'env') {
    lines.push(`${env} is already set in this terminal; Codex will send it to the relay.`);
  } else {
    let saved = false;
    if (win && io.setUserEnv) {
      try {
        io.setUserEnv(env, key.key);
        saved = true;
      } catch (e) {
        lines.push(`Could not save ${env} (${(e as Error).message}).`);
      }
    }
    if (saved) {
      lines.push(`Saved the relay key in the user environment variable ${env}.`);
    } else {
      lines.push(
        `Codex reads the relay key from ${env}. Set it once:`,
        win
          ? `  setx ${env} "${key.key}"`
          : `  export ${env}='${key.key}'   # add this to your shell profile`,
      );
    }
  }
  lines.push(
    '',
    'Next:',
    '  1. Start the relay in its own terminal: agy-relay serve (or node dist/cli.js serve)',
    '  2. Open a NEW terminal and run codex. Restart the Codex desktop app or IDE extension if it is open.',
    'Switch back to the default Codex config with: agy-relay codex-restore',
  );
  io.stdout(lines.join('\n') + '\n');
  return 0;
}

function runCodexRestore(codexHome: string, io: CliIo): number {
  let result;
  try {
    result = codexRestore(codexHome);
  } catch (e) {
    io.stderr(`agy-relay: ${(e as Error).message}\n`);
    return 1;
  }
  const { paths } = result;
  if (result.outcome === 'none') {
    io.stdout(`No agy-relay settings in ${paths.config}; nothing to restore.\n`);
    return 0;
  }
  const lines = [
    result.outcome === 'restored'
      ? 'Codex is back on its previous configuration (agy-relay settings removed, earlier model/provider restored).'
      : 'Removed the agy-relay settings; no earlier model/provider was saved, so Codex uses its defaults.',
    result.deletedConfig
      ? `  config: ${paths.config} deleted (it did not exist before the switch)`
      : `  config: ${paths.config}`,
    `  backup of the config before this restore: ${paths.last}`,
    '',
    'Open a new terminal, and restart the Codex desktop app or IDE extension if it is open.',
  ];
  io.stdout(lines.join('\n') + '\n');
  return 0;
}
