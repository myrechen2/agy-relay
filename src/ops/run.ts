import { parseArgs } from 'node:util';
import type { RelayConfig } from '../types/index.js';
import { ConfigError, loadConfig } from './config.js';
import { resolveApiKey, type ApiKey } from './key.js';
import { createLogger, type Logger, type LogLevel } from './logger.js';
import { currentHostEnv, defaultStateDir, type HostEnv } from './paths.js';
import { codexConfigSnippet } from './snippet.js';

export interface ServeContext {
  config: RelayConfig;
  apiKey: string;
  logger: Logger;
}

export interface CliIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  host?: HostEnv;
  version?: string;
  /** Starts the HTTP server (src/cli.ts passes the http module's startServer). Resolves when it stops. */
  startServer?: (ctx: ServeContext) => Promise<void>;
}

export const USAGE = `Usage: agy-relay <command> [options]

Commands:
  serve          Start the relay (default). Prints the Codex config on first run.
  codex-config   Print the ~/.codex/config.toml block, including the key.
  config         Print the effective configuration as JSON.
  help           Show this help.

Options:
  --config <file>     Config file (default: ./agy-relay.config.json, then <state dir>/config.json)
  --host <host>       Listen address (loopback only)
  --port <port>       Listen port
  --agy <path>        Path to agy / agy.exe
  --backend <kind>    oneshot (default) | acp (experimental: one long-lived \`agy acp\` process)
  --model <name>      Model name to put in the Codex config snippet
  --log-level <lvl>   debug | info | warn | error (default info)
  --log-prompts       Log prompt text (off by default; otherwise only length and hash)
  --record            Record every request (prompts, agy events, SSE) to disk (config record.dir)
  --record-dir <dir>  Where to record (implies --record; default ./recordings)
  -v, --version       Print the version
`;

const COMMANDS = ['serve', 'codex-config', 'config', 'help'] as const;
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
        'log-level': { type: 'string' },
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
  const level = (values['log-level'] ?? 'info') as LogLevel;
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
    await io.startServer({ config, apiKey: key.key, logger });
    return 0;
  } catch (e) {
    logger.error('relay stopped with an error', { error: e });
    return 1;
  }
}
