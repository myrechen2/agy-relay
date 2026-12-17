#!/usr/bin/env node
// Codex compatibility regression (docs/03 §4, task T11): a real Codex CLI talks to a real agy-relay whose
// backend is fake-agy. Checks that Codex accepts our SSE, runs the tool call we return, sends the tool output
// back, and prints our final answer. A second run does the same for Computer Use: a stub `node_repl` MCP
// server (test/kit/stub-node-repl.mjs) stands in for the plugin's server, the model calls its `js` tool and
// the screenshot comes back to agy as a file. Never touches the real agy.
//
//   npm run build
//   node test/e2e/codex-fake-agy.mjs [--codex <path to codex>] [--backend oneshot|acp] [--keep]
//
// Needs Codex CLI (npm i -g @openai/codex). Exits 0 on success, 1 on failure.
/* global console, setTimeout, clearTimeout, fetch */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    codex: { type: 'string', default: 'codex' },
    backend: { type: 'string', default: 'oneshot' },
    keep: { type: 'boolean', default: false },
  },
});

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cli = path.join(repo, 'dist', 'cli.js');
const isWin = process.platform === 'win32';
const fakeAgy = path.join(repo, 'test', 'kit', 'fake-agy', isWin ? 'fake-agy.cmd' : 'fake-agy.mjs');
const MARKER = 'relay-e2e-marker-42';
const FINAL = 'E2E OK: the marker came back from Codex';
const CU_CODE = 'await computer.screenshot()';
const CU_FINAL = 'E2E OK: the screenshot came back from node_repl';
const stubNodeRepl = path.join(repo, 'test', 'kit', 'stub-node-repl.mjs');
const KEY = 'e2e-relay-key-0123456789abcdef';

if (!fs.existsSync(cli)) {
  console.error('dist/cli.js not found: run `npm run build` first');
  process.exit(1);
}

// Not under os.tmpdir(): Codex refuses to set up its helper binaries when CODEX_HOME is in the temp dir.
const scratch = path.join(os.homedir(), '.cache', 'agy-relay-e2e');
fs.mkdirSync(scratch, { recursive: true });
const tmp = fs.mkdtempSync(path.join(scratch, 'run-'));
const dirs = Object.fromEntries(
  ['state', 'ws', 'work', 'codex-home', 'records'].map((d) => {
    const p = path.join(tmp, d);
    fs.mkdirSync(p, { recursive: true });
    return [d, p];
  }),
);

const init = {
  event: {
    event: 'init',
    conversation_id: 'e2e',
    init: { cwd: '{{cwd}}', tools: [], permission_mode: 'request-review' },
  },
};
const resultOf = (out) => ({
  event: {
    event: 'result',
    result: {
      conversation_id: 'e2e',
      status: 'SUCCESS',
      response: JSON.stringify(out),
      structured_output: out,
      usage: { input_tokens: 1000, output_tokens: 20, total_tokens: 1020 },
    },
  },
});
const scenario = {
  runs: [
    {
      steps: [
        init,
        resultOf({
          message: 'Running a command.',
          tool_calls: [{ name: 'exec_command', arguments_json: JSON.stringify({ cmd: `echo ${MARKER}` }) }],
        }),
      ],
    },
    { steps: [init, resultOf({ message: FINAL, tool_calls: [] })] },
    // second codex exec: Computer Use through the node_repl MCP server
    {
      steps: [
        init,
        resultOf({
          message: 'Taking a screenshot.',
          tool_calls: [{ name: 'mcp__node_repl.js', arguments_json: JSON.stringify({ code: CU_CODE }) }],
        }),
      ],
    },
    { steps: [init, resultOf({ message: CU_FINAL, tool_calls: [] })] },
  ],
};
// The same two answers for the ACP backend: one agent message with the contract JSON per turn.
const say = (out) => [
  {
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: JSON.stringify(out) },
      messageId: 'm1',
    },
  },
  { result: { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 } } },
];
scenario.acp = {
  turns: [
    {
      steps: say({
        message: 'Running a command.',
        tool_calls: [{ name: 'exec_command', arguments_json: JSON.stringify({ cmd: `echo ${MARKER}` }) }],
      }),
    },
    { steps: say({ message: FINAL, tool_calls: [] }) },
    {
      steps: say({
        message: 'Taking a screenshot.',
        tool_calls: [{ name: 'mcp__node_repl.js', arguments_json: JSON.stringify({ code: CU_CODE }) }],
      }),
    },
    { steps: say({ message: CU_FINAL, tool_calls: [] }) },
  ],
};
// `agy models` for codex-use's model catalog: one family with three thinking levels.
scenario.subcommands = {
  models: { stdin: 'none', steps: [{ raw: 'fake-model-low\nfake-model-medium\nfake-model-high\n' }] },
};
const acp = args.backend === 'acp';
// Picked up from the relay's cwd. ACP checks the model against what agy offers.
fs.writeFileSync(
  path.join(tmp, 'agy-relay.config.json'),
  JSON.stringify({ models: { '*': { agyModel: 'fake-model-medium' } } }),
);
const scenarioPath = path.join(tmp, 'scenario.json');
fs.writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2));

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function run(cmd, argv, opts) {
  return new Promise((resolve) => {
    // stdin ignored: `codex exec` otherwise waits for more prompt text on stdin.
    const child = spawn(cmd, argv, {
      ...opts,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 180_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: err + String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

const port = await freePort();
const env = {
  ...process.env,
  AGY_RELAY_KEY: KEY,
  AGY_RELAY_HOME: dirs.state,
  AGY_RELAY_WORKSPACE_ROOT: dirs.ws,
  FAKE_AGY_SCENARIO: scenarioPath,
  FAKE_AGY_RECORD_DIR: dirs.records,
};
const relay = spawn(
  process.execPath,
  [cli, 'serve', '--port', String(port), '--agy', fakeAgy, '--backend', args.backend, '--log-level', 'debug'],
  {
    cwd: tmp,
    env,
    shell: false,
    windowsHide: true,
  },
);
let relayLog = '';
relay.stdout.on('data', (c) => (relayLog += c));
relay.stderr.on('data', (c) => (relayLog += c));

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures.push(what);
};

try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      up = (await fetch(`http://127.0.0.1:${port}/healthz`)).ok;
    } catch {
      await sleep(100);
    }
  }
  if (!up) throw new Error(`relay did not start:\n${relayLog}`);

  // Configure Codex the way users do: codex-use writes config.toml and the model catalog.
  const relayCli = (cmd) =>
    run(
      process.execPath,
      [cli, cmd, '--codex-home', dirs['codex-home'], '--port', String(port), '--agy', fakeAgy],
      {
        cwd: tmp,
        env,
        timeoutMs: 60_000,
      },
    );
  const use = await relayCli('codex-use');
  check(use.code === 0, `codex-use exits 0 (${use.err.trim().slice(-200)})`);
  const catalog = JSON.parse(fs.readFileSync(path.join(dirs['codex-home'], 'agy-relay-models.json'), 'utf8'));
  check(
    catalog.models.length === 1 &&
      catalog.models[0].slug === 'fake-model-medium' &&
      catalog.models[0].supported_reasoning_levels.map((l) => l.effort).join() === 'low,medium,high',
    'codex-use wrote a catalog with the agy family and its three levels',
  );
  const listed = await run(args.codex, ['debug', 'models'], {
    cwd: dirs.work,
    env: { ...env, CODEX_HOME: dirs['codex-home'] },
    timeoutMs: 60_000,
  });
  let slugs = [];
  try {
    slugs = JSON.parse(listed.out).models.map((m) => m.slug);
  } catch {
    // reported below
  }
  check(
    slugs.join() === 'fake-model-medium',
    `Codex loads the catalog and lists only agy models (${slugs.join()})`,
  );

  check(
    catalog.models[0].node_repl_disabled === false &&
      catalog.models[0].input_modalities.includes('image') &&
      !('tool_mode' in catalog.models[0]),
    'the catalog turns on image input and Computer Use (node_repl), and leaves Code Mode off',
  );

  const codex = await run(
    args.codex,
    [
      'exec',
      '--skip-git-repo-check',
      '-c',
      'model_reasoning_effort="low"',
      '-C',
      dirs.work,
      `Run echo ${MARKER} and tell me what it printed.`,
    ],
    { cwd: dirs.work, env: { ...env, CODEX_HOME: dirs['codex-home'] }, timeoutMs: 180_000 },
  );
  console.log(`codex exit code ${codex.code}`);

  // Computer Use: register the stub as Codex's node_repl MCP server (TOML literal strings: Windows paths).
  const mcpLog = path.join(tmp, 'node-repl.log');
  fs.appendFileSync(
    path.join(dirs['codex-home'], 'config.toml'),
    `\n[mcp_servers.node_repl]\ncommand = '${process.execPath}'\nargs = ['${stubNodeRepl}', '${mcpLog}']\n`,
  );
  const cu = await run(
    args.codex,
    [
      'exec',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'model_reasoning_effort="low"',
      '-C',
      dirs.work,
      'Use the computer to take a screenshot and tell me what you see.',
    ],
    { cwd: dirs.work, env: { ...env, CODEX_HOME: dirs['codex-home'] }, timeoutMs: 180_000 },
  );
  console.log(`codex (computer use) exit code ${cu.code}`);

  const all = fs
    .readdirSync(dirs.records)
    .filter((f) => /^invocation-\d+\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dirs.records, f), 'utf8')))
    .sort((a, b) => a.startedAt - b.startedAt);
  const records = all.filter((r) => r.subcommand === null);
  const acpProcs = all.filter((r) => r.subcommand === 'acp');
  // One prompt text per agy turn, whichever backend ran it.
  const prompts = acp
    ? acpProcs.flatMap((r) =>
        r.acp.received.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text),
      )
    : records.map((r) => {
        try {
          return JSON.parse(r.stdinLines[0]).message.content;
        } catch {
          return '';
        }
      });

  check(codex.code === 0, 'codex exec exits 0');
  check(codex.out.includes(FINAL), 'codex prints the final answer from fake-agy');
  check(prompts.length === 4, `agy got four turns (two per codex exec), got ${prompts.length}`);
  check(
    /<tool_result id="call_[^"]+" name="exec_command">[\s\S]*relay-e2e-marker-42/.test(prompts[1] ?? ''),
    'the second prompt carries the exec_command output Codex sent back',
  );
  if (acp) {
    const sessions = acpProcs.flatMap((r) => r.acp.sessions);
    check(acpProcs.length === 1 && records.length === 0, 'one long-lived agy acp process served every turn');
    check(
      acpProcs.every((r) => r.argv.join(' ') === 'acp') &&
        sessions.length === 4 &&
        sessions.every((x) => x.cwd.startsWith(dirs.ws) && x.calls.some((c) => c.params.modeId === 'plan')),
      'each turn ran in its own ACP session in plan mode inside the isolated workspace root',
    );
  } else {
    check(
      records.every((r) => r.argv.includes('--mode') && !r.argv.includes('-p') && r.cwd.startsWith(dirs.ws)),
      'agy ran in plan mode, without -p, inside the isolated workspace root',
    );
  }
  if (acp) {
    const levels = acpProcs.flatMap((r) =>
      r.acp.sessions.flatMap((x) => x.calls.filter((c) => c.params.configId === 'thought_level')),
    );
    check(
      levels.length === 4 && levels.every((c) => c.params.value === 'low'),
      'effort low set the ACP thought level to low in every session',
    );
  } else {
    const argvs = records.map((r) => r.argv.join(' '));
    check(
      argvs.length > 0 && argvs.every((a) => a.includes('--model fake-model-low') && !a.includes('--effort')),
      `effort low picked agy's -low model and no --effort was passed (${argvs[0] ?? 'no runs'})`,
    );
  }
  const mcpCalls = fs.existsSync(mcpLog)
    ? fs
        .readFileSync(mcpLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((m) => m.method === 'tools/call')
    : [];
  check(cu.code === 0, 'codex exec (computer use) exits 0');
  check(/<tool name="mcp__node_repl\.js">/.test(prompts[2] ?? ''), 'agy is offered the node_repl js tool');
  check(
    mcpCalls.length === 1 &&
      mcpCalls[0].params.name === 'js' &&
      mcpCalls[0].params.arguments.code === CU_CODE,
    `Codex ran the namespaced js call on the node_repl server (${mcpCalls.length} call(s))`,
  );
  check(
    /<tool_result id="call_[^"]+" name="mcp__node_repl\.js">[\s\S]*stub-screen-marker-77[\s\S]*img\/[0-9a-f]+\.png/.test(
      prompts[3] ?? '',
    ),
    'the next prompt carries the node_repl output and the screenshot saved as an image file',
  );
  check(cu.out.includes(CU_FINAL), 'codex prints the computer-use answer from fake-agy');
  check(!/unsupported call/.test(cu.err), 'Codex accepted the namespaced call');
  check(!/"level":"error"/.test(relayLog), 'relay logged no errors');

  const restore = await relayCli('codex-restore');
  const after = fs.existsSync(path.join(dirs['codex-home'], 'config.toml'))
    ? fs.readFileSync(path.join(dirs['codex-home'], 'config.toml'), 'utf8')
    : '';
  check(
    restore.code === 0 &&
      !after.includes('agyrelay') &&
      !fs.existsSync(path.join(dirs['codex-home'], 'agy-relay-models.json')),
    'codex-restore removes the relay settings and the catalog',
  );
  check(!relayLog.includes(KEY), 'relay log does not contain the key');

  if (failures.length > 0) {
    console.log('\n--- codex stdout ---\n' + codex.out + '\n--- codex stderr ---\n' + codex.err.slice(-4000));
    console.log('\n--- relay log ---\n' + relayLog.slice(-6000));
  }
} catch (e) {
  failures.push(String(e));
  console.error(e);
} finally {
  relay.kill();
  await sleep(300);
  if (args.keep) console.log(`kept ${tmp}`);
  else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(failures.length === 0 ? '\nE2E passed' : `\nE2E failed: ${failures.length} check(s)`);
process.exit(failures.length === 0 ? 0 : 1);
