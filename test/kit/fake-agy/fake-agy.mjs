#!/usr/bin/env node
// fake-agy: a stand-in for the official `agy` CLI used by every test (CLAUDE.md: no test may spawn the real agy).
//
// It replays a scenario file (NDJSON events, stderr lines, delays, exit code) and records what it was given
// (argv, cwd, stdin) so tests can assert on them. Plain Node ESM with no dependencies, so it runs directly with
// `node fake-agy.mjs` on Linux, macOS and Windows (see fake-agy.cmd).
//
// Environment:
//   FAKE_AGY_SCENARIO    path to a scenario JSON file (format: test/kit/fake-agy/README.md). Optional.
//   FAKE_AGY_RECORD_DIR  directory to write invocation-<n>.json records into. Optional.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setInterval } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';

const SUBCOMMANDS = new Set([
  'acp',
  'agent',
  'agents',
  'changelog',
  'conversations',
  'help',
  'install',
  'login',
  'logout',
  'mcp',
  'models',
  'plugin',
  'plugins',
  'remote-control',
  'update',
  'usage',
]);

/**
 * Flags the relay must never pass (CLAUDE.md, ADR-000, ADR-003). The fake refuses loudly so tests notice.
 * Names without dashes: agy uses Go's flag package, where -print and --print are the same flag.
 */
const FORBIDDEN_FLAGS = new Set([
  'p',
  'print',
  'prompt',
  'i',
  'prompt-interactive',
  'dangerously-skip-permissions',
]);

const DEFAULT_SUBCOMMANDS = {
  // `agy login --status` (agy 1.5.x): exit 0 when signed in. Scenarios override it to simulate a signed-out agy.
  login: { stdin: 'none', steps: [{ raw: 'Signed in.\n' }], exitCode: 0 },
  models: { stdin: 'none', steps: [{ raw: 'fake-model-pro\nfake-model-flash\n' }], exitCode: 0 },
  usage: {
    stdin: 'none',
    steps: [{ raw: '{"fake":true,"remaining_percent":100}\n' }],
    exitCode: 0,
  },
};

const DEFAULT_SCENARIO = {
  description: 'built-in: echo the prompt back as a plain text result',
  steps: [
    {
      event: {
        event: 'init',
        conversation_id: 'fake-conv-1',
        init: { cwd: '{{cwd}}', tools: [], permission_mode: 'request-review' },
      },
    },
    {
      event: {
        event: 'result',
        result: { conversation_id: 'fake-conv-1', status: 'SUCCESS', response: '{{prompt}}' },
      },
    },
  ],
  exitCode: 0,
};

const argv = process.argv.slice(2);
const recordDir = process.env.FAKE_AGY_RECORD_DIR || '';
const subcommand = argv[0] && SUBCOMMANDS.has(argv[0]) ? argv[0] : null;

const record = {
  pid: process.pid,
  argv,
  cwd: process.cwd(),
  subcommand,
  startedAt: Date.now(),
  stdin: null,
  stdinClosed: false,
  stdinLines: [],
  runIndex: null,
  grandchildPids: [],
  finishedAt: null,
  exitCode: null,
};
let recordPath = null;

function claimFile(prefix) {
  for (let n = 0; n < 10_000; n++) {
    const p = path.join(recordDir, `${prefix}-${n}.json`);
    try {
      fs.closeSync(fs.openSync(p, 'wx'));
      return { path: p, index: n };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('fake-agy: could not claim a record file');
}

function saveRecord() {
  if (recordPath) fs.writeFileSync(recordPath, JSON.stringify(record, null, 1));
}

async function finish(code) {
  record.exitCode = code;
  record.finishedAt = Date.now();
  saveRecord();
  // Let stdout/stderr drain before exiting (pipes are async on POSIX).
  await new Promise((resolve) => process.stdout.write('', resolve));
  await new Promise((resolve) => process.stderr.write('', resolve));
  process.exit(code);
}

function fail(code, message) {
  process.stderr.write(`fake-agy: ${message}\n`);
  return finish(code);
}

function loadScenario() {
  const file = process.env.FAKE_AGY_SCENARIO;
  if (!file) return DEFAULT_SCENARIO;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readAllStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function substitute(value, vars) {
  if (typeof value === 'string') {
    return value.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)]));
  }
  return value;
}

function write(stream, text) {
  return new Promise((resolve) => {
    if (!stream.write(text)) stream.once('drain', resolve);
    else resolve();
  });
}

function spawnGrandchild() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  record.grandchildPids.push(child.pid);
  saveRecord();
}

async function runSteps(scenario, vars) {
  for (const step of scenario.steps ?? []) {
    if ('event' in step) await write(process.stdout, JSON.stringify(substitute(step.event, vars)) + '\n');
    else if ('raw' in step) await write(process.stdout, substitute(step.raw, vars));
    else if ('stderr' in step) {
      const s = substitute(step.stderr, vars);
      await write(process.stderr, s.endsWith('\n') ? s : s + '\n');
    } else if ('sleepMs' in step) await sleep(step.sleepMs);
    else if ('spawnGrandchild' in step) spawnGrandchild();
    else if ('hang' in step) {
      saveRecord();
      setInterval(() => {}, 1 << 30);
      await new Promise(() => {});
    } else throw new Error(`fake-agy: unknown step ${JSON.stringify(step)}`);
  }
}

async function main() {
  if (recordDir) {
    fs.mkdirSync(recordDir, { recursive: true });
    recordPath = claimFile('invocation').path;
    saveRecord();
  }

  for (const a of argv) {
    const name = a.startsWith('-') ? a.replace(/^-+/, '').split('=')[0] : null;
    if (name && FORBIDDEN_FLAGS.has(name)) return fail(99, `forbidden flag ${a} (see CLAUDE.md)`);
  }

  let scenario = loadScenario();
  if (subcommand) {
    scenario = scenario.subcommands?.[subcommand] ?? DEFAULT_SUBCOMMANDS[subcommand];
    if (!scenario) return fail(1, `subcommand ${subcommand} is not simulated`);
  } else {
    if (flagValue('--input-format') === 'stream-json' && flagValue('--output-format') !== 'stream-json') {
      return fail(2, '--input-format stream-json requires --output-format stream-json');
    }
    if (Array.isArray(scenario.runs)) {
      const runIndex = recordDir ? claimFile('run').index : 0;
      record.runIndex = runIndex;
      scenario = scenario.runs[Math.min(runIndex, scenario.runs.length - 1)];
    }
  }

  let prompt = '';
  if ((scenario.stdin ?? 'eof') === 'eof') {
    const text = await readAllStdin();
    record.stdin = text;
    record.stdinClosed = true;
    record.stdinLines = text.split('\n').filter((l) => l.trim() !== '');
    saveRecord();
    if (!subcommand && flagValue('--input-format') === 'stream-json') {
      for (const line of record.stdinLines) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return fail(1, 'invalid JSON on stdin');
        }
        if (typeof msg.event !== 'string') return fail(1, 'stdin message has no event field');
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          if (content.some((b) => b?.type !== 'text'))
            return fail(1, 'only text content blocks are supported');
          prompt += content.map((b) => b.text).join('');
        } else if (typeof content === 'string') prompt += content;
      }
    }
  }

  const vars = {
    prompt,
    promptLength: prompt.length,
    cwd: process.cwd(),
    pid: process.pid,
    model: flagValue('--model') ?? '',
    runIndex: record.runIndex ?? 0,
  };
  await runSteps(scenario, vars);
  return finish(scenario.exitCode ?? 0);
}

main().catch((err) => fail(70, err?.stack ?? String(err)));
