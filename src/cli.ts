#!/usr/bin/env node
/**
 * CLI entry (`agy-relay serve`) and composition root: the only file that joins ops (config, key, logger)
 * with the HTTP server. Modules themselves never import each other outside docs/02 §3.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { OneShotBackend } from './backend/index.js';
import { assertSafeAgyArgs } from './guard/index.js';
import { startServer } from './http/index.js';
import { runCli } from './ops/index.js';

const require = createRequire(import.meta.url);
let version = '0.0.0';
try {
  version = (require('../package.json') as { version: string }).version;
} catch {
  // running from an unusual layout; the version is informational only
}

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  version,
  startServer,
  // codex-use: persist the relay key for new terminals. setx writes HKCU\Environment and notifies Explorer.
  // codex-use: the agy models to list in Codex's model catalog.
  listAgyModels: (config) =>
    new OneShotBackend({
      agyPath: config.agy.path,
      checkArgs: assertSafeAgyArgs,
      utilityTimeoutMs: 45_000,
    }).listModels(),
  setUserEnv:
    process.platform === 'win32'
      ? (name, value) => {
          execFileSync('setx', [name, value], { shell: false, stdio: 'ignore', windowsHide: true });
        }
      : undefined,
});
