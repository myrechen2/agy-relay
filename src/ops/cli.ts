#!/usr/bin/env node
/** CLI entry (`agy-relay serve`). T10 passes the HTTP server's start function as `startServer`. */
import { createRequire } from 'node:module';
import { runCli } from './run.js';

const require = createRequire(import.meta.url);
let version = '0.0.0';
try {
  version = (require('../../package.json') as { version: string }).version;
} catch {
  // running from an unusual layout; the version is informational only
}

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  version,
});
