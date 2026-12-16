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
import { clearTimeout, setInterval, setTimeout } from 'node:timers';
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
  if (!recordPath) return;
  const text = JSON.stringify(record, null, 1);
  // Write-then-rename so a reader never sees a half-written record (ACP records are rewritten often).
  const tmp = `${recordPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, recordPath);
  } catch {
    fs.writeFileSync(recordPath, text);
  }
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

// ---------------------------------------------------------------------------------------------------------
// `agy acp`: a fake ACP agent (JSON-RPC 2.0, one message per line). Shapes follow the real agy 1.5.32 session in
// test/fixtures/agy/1.5.32/acp-hello.log.json; tool calls, permission requests and cancel follow the ACP spec
// (not yet seen from the real agy). Scenario key `acp`, format in README.md.

const DEFAULT_ACP_MODELS = ['fake-model-low', 'fake-model-medium', 'fake-model-high'];

function defaultSessionResult() {
  return {
    sessionId: '{{sessionId}}',
    models: {
      availableModels: DEFAULT_ACP_MODELS.map((m) => ({ modelId: m, name: m })),
      currentModelId: 'fake-model-high',
    },
    modes: {
      currentModeId: 'default',
      availableModes: ['default', 'accept-edits', 'plan'].map((id) => ({ id, name: id })),
    },
    configOptions: [
      {
        id: 'model',
        type: 'select',
        currentValue: 'fake-model',
        options: [{ value: 'fake-model', name: 'Fake' }],
      },
      {
        id: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value })),
      },
      {
        id: 'mode',
        type: 'select',
        currentValue: 'default',
        options: ['default', 'accept-edits', 'plan'].map((value) => ({ value, name: value })),
      },
    ],
  };
}

const DEFAULT_ACP_TURN = {
  steps: [
    { update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 } },
    {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '{{prompt}}' },
        messageId: 'step-1',
      },
    },
    {
      result: {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 1,
          totalTokens: 12,
        },
      },
    },
  ],
};

async function runAcp(spec) {
  record.acp = { received: [], sessions: [] };
  const vars = { cwd: process.cwd(), pid: process.pid };
  for (const line of spec.startStderr ?? []) await write(process.stderr, substitute(line, vars) + '\n');
  if (spec.exitOnStart !== undefined) return finish(spec.exitOnStart);
  if (spec.hangOnStart) {
    saveRecord();
    setInterval(() => {}, 1 << 30);
    return new Promise(() => {});
  }

  let nextId = 1;
  let turnIndex = 0;
  const waiting = new Map(); // our request id -> resolve
  const sessions = new Map(); // sessionId -> { cwd, cancel: () => void }
  const methodOverrides = spec.methods ?? {};

  const send = (msg) => write(process.stdout, JSON.stringify(msg) + '\n');
  const notify = (sessionId, update) =>
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  const ask = (method, params) =>
    new Promise((resolve) => {
      const id = `agent-${nextId++}`;
      waiting.set(id, resolve);
      void send({ jsonrpc: '2.0', id, method, params });
    });

  async function playTurn(id, params) {
    const sessionId = params.sessionId;
    const session = sessions.get(sessionId);
    if (!session)
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown session ${sessionId}` } });
    const turns = spec.turns ?? [DEFAULT_ACP_TURN];
    // Counted across processes (like `runs`), so a turn that exits is not replayed by the next process.
    const n = recordDir ? claimFile('acp-turn').index : turnIndex++;
    const turn = turns[Math.min(n, turns.length - 1)];
    const prompt = (params.prompt ?? []).map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('');
    const tv = { ...vars, cwd: session.cwd, sessionId, prompt, promptLength: prompt.length };
    let cancelled = false;
    let wake = () => {};
    session.cancel = () => {
      cancelled = !turn.ignoreCancel;
      wake();
    };
    const pause = (ms) =>
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    for (const step of turn.steps ?? []) {
      if (cancelled) break;
      if ('update' in step) await notify(sessionId, substitute(step.update, tv));
      else if ('requestPermission' in step) {
        const answer = await ask('session/request_permission', {
          sessionId,
          ...substitute(step.requestPermission, tv),
        });
        session.permissionAnswers.push(answer);
        saveRecord();
      } else if ('sleepMs' in step) await pause(step.sleepMs);
      else if ('stderr' in step) await write(process.stderr, substitute(step.stderr, tv) + '\n');
      else if ('exit' in step) return finish(step.exit);
      else if ('hang' in step) await new Promise(() => {});
      else if ('error' in step) return send({ jsonrpc: '2.0', id, error: substitute(step.error, tv) });
      else if ('result' in step) return send({ jsonrpc: '2.0', id, result: substitute(step.result, tv) });
      else throw new Error(`fake-agy: unknown acp step ${JSON.stringify(step)}`);
    }
    if (cancelled) return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }

  async function handle(msg) {
    record.acp.received.push(msg);
    saveRecord();
    if (msg.method === undefined) {
      waiting.get(msg.id)?.(msg.result ?? { error: msg.error });
      waiting.delete(msg.id);
      return;
    }
    const { id, method, params = {} } = msg;
    if (method === 'session/cancel') {
      sessions.get(params.sessionId)?.cancel?.();
      return;
    }
    if (id === undefined) return;
    const override = methodOverrides[method];
    if (override?.error) return send({ jsonrpc: '2.0', id, error: override.error });
    if (override?.sleepMs) await sleep(override.sleepMs);
    switch (method) {
      case 'initialize':
        return send({
          jsonrpc: '2.0',
          id,
          result: override?.result ?? {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
              sessionCapabilities: { close: {} },
            },
            agentInfo: { name: 'fake-agy ACP', version: '0.0.0' },
            authMethods: [],
          },
        });
      case 'session/new': {
        const sessionId = `fake-session-${sessions.size + 1}`;
        const entry = {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers,
          calls: [],
          permissionAnswers: [],
        };
        sessions.set(sessionId, entry);
        record.acp.sessions.push(entry);
        saveRecord();
        const result = substitute(override?.result ?? defaultSessionResult(), {
          ...vars,
          sessionId,
          cwd: params.cwd,
        });
        return send({ jsonrpc: '2.0', id, result });
      }
      case 'session/prompt':
        return playTurn(id, params);
      case 'session/set_mode':
      case 'session/set_model':
      case 'session/set_config_option':
      case 'session/close': {
        sessions.get(params.sessionId)?.calls.push({ method, params });
        saveRecord();
        return send({ jsonrpc: '2.0', id, result: override?.result ?? {} });
      }
      default:
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        void fail(1, 'acp: invalid JSON on stdin');
        return;
      }
      handle(msg).catch((err) => fail(70, err?.stack ?? String(err)));
    }
  });
  await new Promise((resolve) => process.stdin.on('end', resolve));
  return finish(0);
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
  if (subcommand === 'acp') return runAcp(scenario.acp ?? {});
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
