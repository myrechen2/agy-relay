#!/usr/bin/env node
/**
 * CLI entry (`agy-relay serve`) and composition root: the only file that joins ops (config, key, logger)
 * with the HTTP server. Modules themselves never import each other outside docs/02 §3.
 */
import { createRequire } from 'node:module';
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
});
