/**
 * Composition and lifecycle (T10): wires OneShotBackend + guard + relay-core into the Hono app and listens on
 * the configured loopback address. `startServer` matches the CLI's `startServer` hook (src/ops/run.ts).
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { AcpBackend, OneShotBackend } from '../backend/index.js';
import { createRelayCore } from '../core/index.js';
import type { CoreLogger, Recorder, RelayCore } from '../core/index.js';
import { assertSafeAgyArgs, createGuard } from '../guard/index.js';
import type { AgyBackend, RelayConfig } from '../types/index.js';
import { createFileRecorder } from '../ops/index.js';
import { createApp } from './app.js';

export interface ServerOptions {
  config: RelayConfig;
  apiKey: string;
  logger?: CoreLogger & { addSecret?(value: string): void };
  /**
   * Default: per config.agy.backend, a OneShotBackend or an AcpBackend for config.agy.path whose argv the guard
   * checks before every spawn. A backend with a close() method is closed when the server closes.
   */
  backend?: AgyBackend;
  recorder?: Recorder;
  /** Overrides config.listen.port (0 = pick a free port). */
  port?: number;
  /** Called once the port is bound, with the Codex base URL (e.g. http://127.0.0.1:8787/v1). */
  onListening?: (url: string) => void;
}

export interface RunningServer {
  /** e.g. http://127.0.0.1:8787 */
  url: string;
  port: number;
  core: RelayCore;
  close(): Promise<void>;
}

const silent: CoreLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** Leftover isolated dirs older than this are removed at start-up. */
const STALE_WORKSPACE_MS = 24 * 60 * 60 * 1000;

export function defaultBackend(config: RelayConfig): AgyBackend {
  if (config.agy.backend === 'acp') {
    // `agy acp` takes no run flags; agy.extraArgs apply to the one-shot backend only.
    return new AcpBackend({ agyPath: config.agy.path, checkArgs: assertSafeAgyArgs });
  }
  return new OneShotBackend({
    agyPath: config.agy.path,
    extraArgs: config.agy.extraArgs,
    checkArgs: assertSafeAgyArgs,
  });
}

/** Starts listening and resolves once the port is bound. */
export async function listen(opts: ServerOptions): Promise<RunningServer> {
  const { config } = opts;
  const logger = opts.logger ?? silent;
  opts.logger?.addSecret?.(opts.apiKey);
  const guard = createGuard(config, { logger });
  const backend = opts.backend ?? defaultBackend(config);
  let recorder = opts.recorder;
  if (!recorder && config.record.enabled) {
    recorder = createFileRecorder(config.record.dir, { secrets: [opts.apiKey] });
    logger.warn('record mode is on: full prompts and agy output are written to disk', {
      dir: config.record.dir,
    });
  }
  const core = createRelayCore({
    config,
    backend,
    guard,
    logger,
    ...(recorder ? { recorder } : {}),
  });
  if (config.agy.backend === 'acp') {
    logger.warn(
      'agy.backend is "acp": experimental (T17), model and mode selection are not verified with agy yet',
    );
    if (config.agy.extraArgs.length > 0) logger.warn('agy.extraArgs are ignored with agy.backend "acp"');
  }
  if (!config.models['*']) {
    logger.warn(
      'no default model: add "models": { "*": { "agyModel": "<agy model id, e.g. gemini-4-hydrogen-medium>" } } to the config; until then Codex model names go to agy --model as they are',
    );
  }
  const withLogin = backend as Partial<Pick<OneShotBackend, 'loginStatus'>>;
  if (typeof withLogin.loginStatus === 'function') {
    // Health check only: agy opens a browser and blocks for 60 s on every request when signed out (spike S0 F3).
    void withLogin.loginStatus.call(backend).then((signedIn) => {
      if (signedIn === false) {
        logger.warn('agy is not signed in: run "agy login" in a terminal before using Codex with the relay');
      } else if (signedIn === undefined) {
        logger.warn('could not check the agy login status (agy login --status gave no clear answer)');
      } else {
        logger.info('agy is signed in');
      }
    });
  }
  guard
    .sweepStale(STALE_WORKSPACE_MS)
    .then((removed) => {
      if (removed.length > 0) logger.info('removed stale isolated dirs', { count: removed.length });
    })
    .catch(() => {});

  const app = createApp({ core, apiKey: opts.apiKey, logger });
  const host = config.listen.host;
  const port = opts.port ?? config.listen.port;
  const server = await new Promise<Server>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, hostname: host, port }, () => resolve(s as Server)) as Server;
    s.once('error', reject);
  });
  // SSE responses can legitimately take as long as agy does; keepalives keep the socket busy.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  const bound = (server.address() as AddressInfo).port;
  const urlHost = host.includes(':') ? `[${host}]` : host;
  logger.info('agy-relay listening', { url: `http://${urlHost}:${bound}/v1` });
  opts.onListening?.(`http://${urlHost}:${bound}/v1`);

  let closing: Promise<void> | undefined;
  return {
    url: `http://${urlHost}:${bound}`,
    port: bound,
    core,
    close: () =>
      (closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Open SSE streams would hold close() forever; their requests abort and kill agy.
        server.closeAllConnections?.();
      }).then(async () => {
        // A long-lived backend (ACP) owns an agy process that must not outlive the server.
        const closable = backend as Partial<{ close(): Promise<void> }>;
        if (typeof closable.close === 'function') await closable.close.call(backend).catch(() => {});
      })),
  };
}

/**
 * The CLI hook: listen, then run until SIGINT/SIGTERM (Ctrl+C on Windows). Resolves after a clean shutdown;
 * rejects if the port cannot be bound.
 */
export async function startServer(opts: ServerOptions): Promise<void> {
  const running = await listen(opts);
  const logger = opts.logger ?? silent;
  await new Promise<void>((resolve) => {
    const stop = (sig: string) => {
      logger.info('shutting down', { signal: sig });
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      void running.close().then(resolve);
    };
    const onInt = () => stop('SIGINT');
    const onTerm = () => stop('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
  });
}
