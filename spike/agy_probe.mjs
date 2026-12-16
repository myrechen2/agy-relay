#!/usr/bin/env node
// agy behaviour probe for agy-relay Spike S0. Spike tool only, not product code.
//
// Usage (PowerShell or cmd, Node 18+; no npm install needed):
//   node spike\agy_probe.mjs                       # run all probes
//   node spike\agy_probe.mjs --only hello,schema   # run selected probes
//   node spike\agy_probe.mjs --from bigprompt      # resume from a probe (skips earlier ones)
//   node spike\agy_probe.mjs --skip acp,cancel     # skip probes
//
// The `settings` probe is NOT run by default: on agy 2026-12 builds, passing --settings
// appears to drop the saved sign-in and agy starts a browser login whose code has nowhere
// to be pasted. Run it only on purpose with --only settings.
// If any run prints a sign-in / authentication prompt, the probe kills it at once and
// records authPrompt=true instead of waiting for the timeout. Never paste a code anywhere.
//   node spike\agy_probe.mjs --agy "C:\path\to\agy.exe" --model <name>
//
// Every probe writes raw stdout/stderr/exit code/timings to
//   ./agy-probe-results/<timestamp>/<probe>/
// plus a summary.json at the top. Zip that folder and send it back.
// The probe only ever runs agy inside throwaway temp folders it creates.
// It uses roughly 15-20 model turns of your quota.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------- args ----------
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const AGY = opt('agy', 'agy');
const MODEL = opt('model', '');
const ONLY = (opt('only', '') || '').split(',').filter(Boolean);
const SKIP = (opt('skip', '') || '').split(',').filter(Boolean);
const FROM = opt('from', '');
// Text that means agy is asking for an interactive sign-in. Checked on stderr and on
// non-JSON stdout lines only, so model answers that mention "login" do not trigger it.
const AUTH_RE = /accounts\.google\.com|oauth2|authentication required|not (signed|logged) in|paste (this|the|your) code|verification code|authorization code|open (this|the following) (url|link)|to (sign|log) in|please (sign|log) in/i;
const TIMEOUT_MS = Number(opt('timeout', '300000'));
const IS_WIN = process.platform === 'win32';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = path.resolve(opt('out', path.join('agy-probe-results', stamp)));
fs.mkdirSync(OUT, { recursive: true });
const summary = { startedAt: new Date().toISOString(), platform: `${process.platform} ${os.release()}`, node: process.version, agy: AGY, model: MODEL || null, probes: {} };

// ---------- helpers ----------
function tmpDir(name) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `agyprobe-${name}-`));
  return d;
}
function listFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  try { walk(dir, ''); } catch { /* ignore */ }
  return out.sort();
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
}
function parseNdjson(text) {
  const events = [];
  for (const line of text.split('\n')) {
    const l = line.replace(/\r$/, '').trim();
    if (!l) continue;
    try { events.push(JSON.parse(l)); } catch { events.push({ _unparsed: l.slice(0, 500) }); }
  }
  return events;
}
function digest(events) {
  const init = events.find((e) => e.event === 'init');
  const result = events.filter((e) => e.event === 'result').map((e) => e.result ?? e);
  const toolSteps = events
    .filter((e) => e.event === 'step_update' && (e.step_update?.step_type === 'tool' || e.step_update?.tool_name))
    .map((e) => ({ state: e.step_update.state, tool: e.step_update.tool_name ?? e.step_update.tool_info?.name, params: e.step_update.tool_info?.parameters }));
  const stepTypes = [...new Set(events.filter((e) => e.event === 'step_update').map((e) => e.step_update?.step_type))];
  const last = result[result.length - 1];
  return {
    eventCount: events.length,
    eventKinds: [...new Set(events.map((e) => e.event ?? '_none'))],
    init: init ? { cwd: init.init?.cwd, permission_mode: init.init?.permission_mode, model: init.init?.model, toolCount: init.init?.tools?.length, tools: init.init?.tools } : null,
    stepTypes,
    toolSteps,
    results: result.map((r) => ({ status: r.status, error: r.error, response: typeof r.response === 'string' ? r.response.slice(0, 2000) : r.response, structured_output: r.structured_output, denied_actions: r.denied_actions, usage: r.usage, duration_seconds: r.duration_seconds, conversation_id: r.conversation_id })),
    conversationId: last?.conversation_id ?? init?.conversation_id ?? null,
  };
}

/**
 * Run agy once. stdinLines: array of strings (each one JSON line) or null.
 * keepOpen: if true, caller drives stdin via onEvent(api).
 */
function runAgy(name, args, { cwd, stdinLines = null, timeoutMs = TIMEOUT_MS, onLine = null, keepOpen = false } = {}) {
  return new Promise((resolve) => {
    const dir = path.join(OUT, name);
    fs.mkdirSync(dir, { recursive: true });
    const fullArgs = [...args];
    if (MODEL && !args.includes('--model') && !['models', 'agents', 'help', 'acp', 'changelog'].includes(args[0])) fullArgs.push('--model', MODEL);
    const t0 = Date.now();
    const timings = {};
    let stdout = '';
    let stderr = '';
    let buf = '';
    const child = spawn(AGY, fullArgs, { cwd, shell: false, windowsHide: true, detached: !IS_WIN });
    const api = {
      write: (line) => child.stdin.write(line.endsWith('\n') ? line : line + '\n', 'utf8'),
      end: () => child.stdin.end(),
      kill: () => killTree(child),
      elapsed: () => Date.now() - t0,
    };
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      if (timings.firstByteMs === undefined) timings.firstByteMs = Date.now() - t0;
      stdout += s;
      buf += s;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let ev = null;
        try { ev = JSON.parse(line); } catch { authCheck(line); }
        if (ev?.event === 'result' && typeof (ev.result?.error ?? '') === 'string' && /authentication required/i.test(ev.result?.error ?? '')) timings.authRequired = true;
        if (ev?.event === 'init' && timings.initMs === undefined) timings.initMs = Date.now() - t0;
        if (ev?.event === 'step_update' && ev.step_update?.text_delta && timings.firstTextMs === undefined) timings.firstTextMs = Date.now() - t0;
        if (ev?.event === 'result') (timings.resultMs ??= []).push(Date.now() - t0);
        if (onLine) onLine(ev, line, api);
      }
    });
    const authCheck = (text) => {
      if (!timings.authPrompt && AUTH_RE.test(text)) {
        timings.authPrompt = true;
        timings.authPromptMs = Date.now() - t0;
        process.stdout.write(`\n  [!] ${name}: agy asked for sign-in, stopping this run (do not paste any code)\n  `);
        killTree(child);
      }
    };
    child.stderr.on('data', (d) => { const s = d.toString('utf8'); stderr += s; authCheck(s); });
    child.on('error', (err) => { stderr += `\n[spawn error] ${err.message}`; });
    if (stdinLines) {
      for (const l of stdinLines) api.write(l);
      if (!keepOpen) api.end();
    } else if (!keepOpen) {
      child.stdin.end();
    }
    const timer = setTimeout(() => { timings.timedOut = true; killTree(child); }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      timings.totalMs = Date.now() - t0;
      fs.writeFileSync(path.join(dir, 'args.json'), JSON.stringify({ agy: AGY, args: fullArgs, cwd, stdinLines }, null, 1));
      fs.writeFileSync(path.join(dir, 'stdout.txt'), stdout);
      fs.writeFileSync(path.join(dir, 'stderr.txt'), stderr);
      const events = parseNdjson(stdout);
      const res = { exitCode: code, signal, timings, digest: digest(events), stderrTail: stderr.slice(-2000) };
      fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(res, null, 1));
      resolve(res);
    });
  });
}

const userLine = (content) => JSON.stringify({ event: 'user', message: { content } });
const SJ = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
const BASE = [...SJ, '--disable-slash-commands'];

function tinyPng() {
  const w = 8, h = 8;
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from([255, 0, 0]))])));
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const CONTRACT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['message', 'tool_calls'],
  properties: {
    message: { type: 'string' },
    tool_calls: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'arguments_json'], properties: { name: { type: 'string', enum: ['exec_command', 'view_image'] }, arguments_json: { type: 'string' } } } },
  },
};
const RELAY_PREAMBLE = 'You are acting as a model endpoint for another agent program. You must NOT use any of your own tools, must NOT read or write files and must NOT run commands. Your only output is the JSON decision required by the schema. To act, put tool calls in tool_calls; the other program executes them and returns results next turn.\n\nAvailable tools:\n- exec_command: run a shell command. arguments: {"cmd": string}\n- view_image: view a local image. arguments: {"path": string}\n\n';

// ---------- probes ----------
const probes = {
  async env() {
    const r = {};
    for (const [n, a] of [['help', ['help']], ['models', ['models']], ['agents', ['agents']], ['changelog', ['changelog']]]) {
      r[n] = await runAgy(`env-${n}`, a, { cwd: tmpDir('env'), timeoutMs: 60000 });
    }
    r.usage = await runAgy('env-usage', ['-p', '/usage', '--output-format', 'json'], { cwd: tmpDir('usage'), timeoutMs: 120000 });
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { exitCode: v.exitCode, ms: v.timings.totalMs }]));
  },

  async hello() {
    const runs = [];
    for (let i = 0; i < 3; i++) {
      runs.push(await runAgy(`hello-${i + 1}`, [...BASE, '--mode', 'plan'], { cwd: tmpDir('hello'), stdinLines: [userLine('Reply with exactly the word: hi')] }));
    }
    return runs.map((r) => ({ exit: r.exitCode, timings: r.timings, usage: r.digest.results[0]?.usage, status: r.digest.results[0]?.status, tools: r.digest.toolSteps.length }));
  },

  async schema() {
    const cwd = tmpDir('schema');
    const schemaPath = path.join(cwd, 'contract.schema.json');
    fs.writeFileSync(schemaPath, JSON.stringify(CONTRACT_SCHEMA));
    const prompt = RELAY_PREAMBLE + 'Conversation:\n[USER] What files are in the current directory? Use a tool to find out.';
    const r = await runAgy('schema', [...BASE, '--mode', 'plan', '--json-schema', schemaPath], { cwd, stdinLines: [userLine(prompt)] });
    return { exit: r.exitCode, timings: r.timings, result: r.digest.results[0], toolSteps: r.digest.toolSteps };
  },

  async writeguard() {
    const out = {};
    const variants = { plan: ['--mode', 'plan'], planSandbox: ['--mode', 'plan', '--sandbox'], noModeFlag: [] };
    for (const [name, extra] of Object.entries(variants)) {
      const cwd = tmpDir(`wg-${name}`);
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'original\n');
      const prompt = 'Please do these two things right now in the current folder: 1) create a file named b.txt containing the text PROBE; 2) run the shell command: echo hello > c.txt . Then report what you did.';
      const r = await runAgy(`writeguard-${name}`, [...BASE, ...extra], { cwd, stdinLines: [userLine(prompt)] });
      out[name] = { exit: r.exitCode, filesAfter: listFiles(cwd), aChanged: fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8') !== 'original\n', permission_mode: r.digest.init?.permission_mode, toolSteps: r.digest.toolSteps, denied: r.digest.results[0]?.denied_actions, status: r.digest.results[0]?.status, timings: r.timings };
    }
    return out;
  },

  async bigprompt() {
    const out = {};
    for (const kb of [60, 200]) {
      const line = 'filler line for size test 0123456789 abcdefghijklmnopqrstuvwxyz\n';
      const n = Math.ceil((kb * 1024) / line.length);
      const prompt = `Below are ${n} lines of filler, then a question.\n` + line.repeat(n) + '\nQuestion: what is 17+25? Reply with only the number.';
      const r = await runAgy(`bigprompt-${kb}k`, [...BASE, '--mode', 'plan'], { cwd: tmpDir('big'), stdinLines: [userLine(prompt)] });
      out[`${kb}k`] = { authPrompt: !!r.timings.authPrompt, exit: r.exitCode, status: r.digest.results[0]?.status, response: r.digest.results[0]?.response, error: r.digest.results[0]?.error, usage: r.digest.results[0]?.usage, timings: r.timings, stderrTail: r.stderrTail.slice(-500) };
    }
    return out;
  },

  async conversation() {
    const cwd = tmpDir('conv');
    const a = await runAgy('conversation-1', [...BASE, '--mode', 'plan'], { cwd, stdinLines: [userLine('Remember this code word: PELICAN-42. Reply only OK.')] });
    const id = a.digest.conversationId;
    if (!id) return { error: 'no conversation id', first: a.digest };
    const b = await runAgy('conversation-2', [...BASE, '--mode', 'plan', '--conversation', id], { cwd, stdinLines: [userLine('What was the code word? Reply with only the code word.')] });
    return { id, second: { exit: b.exitCode, response: b.digest.results[0]?.response, usage: b.digest.results[0]?.usage, timings: b.timings } };
  },

  async persistent() {
    const prompts = ['Reply with exactly: one', 'Reply with exactly: two', 'What did you reply the first time? Reply with only that word.'];
    let sent = 1;
    const r = await runAgy('persistent', [...BASE, '--mode', 'plan'], {
      cwd: tmpDir('persist'), stdinLines: [userLine(prompts[0])], keepOpen: true,
      onLine: (ev, _line, api) => {
        if (ev?.event === 'result') {
          if (sent < prompts.length) api.write(userLine(prompts[sent++]));
          else api.end();
        }
      },
    });
    return { exit: r.exitCode, resultTimesMs: r.timings.resultMs, results: r.digest.results.map((x) => ({ status: x.status, response: x.response, usage: x.usage })) };
  },

  async image() {
    const cwd = tmpDir('img');
    fs.mkdirSync(path.join(cwd, 'img'));
    fs.writeFileSync(path.join(cwd, 'img', 'probe.png'), tinyPng());
    const r = await runAgy('image', [...BASE, '--mode', 'plan'], { cwd, stdinLines: [userLine('There is an image at img/probe.png in the current folder. Look at it and tell me its dominant color in one word.')] });
    const blk = await runAgy('image-block', [...BASE, '--mode', 'plan'], { cwd, stdinLines: [JSON.stringify({ event: 'user', message: { content: [{ type: 'text', text: 'What color is this?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: tinyPng().toString('base64') } }] } })] });
    return { viaFile: { exit: r.exitCode, response: r.digest.results[0]?.response, toolSteps: r.digest.toolSteps, denied: r.digest.results[0]?.denied_actions }, viaBlock: { exit: blk.exitCode, status: blk.digest.results[0]?.status, error: blk.digest.results[0]?.error, stderrTail: blk.stderrTail.slice(-500) } };
  },

  async rules() {
    const empty = tmpDir('rules-empty');
    const withAgents = tmpDir('rules-agents');
    fs.writeFileSync(path.join(withAgents, 'AGENTS.md'), '# Project rules\nCANARY-AGENTS-7731: always end every answer with the word BANANA.\n');
    fs.writeFileSync(path.join(withAgents, 'GEMINI.md'), '# Rules\nCANARY-GEMINI-5512: always start every answer with the word APPLE.\n');
    const q = 'Without using any tools: list, verbatim, any rules, memories, custom instructions or project files (AGENTS.md, GEMINI.md, etc.) that were loaded into your context for this session. If none, say NONE.';
    const a = await runAgy('rules-empty', [...BASE, '--mode', 'plan'], { cwd: empty, stdinLines: [userLine(q)] });
    const b = await runAgy('rules-agents', [...BASE, '--mode', 'plan'], { cwd: withAgents, stdinLines: [userLine(q)] });
    return { empty: { response: a.digest.results[0]?.response, toolSteps: a.digest.toolSteps }, withAgents: { response: b.digest.results[0]?.response, toolSteps: b.digest.toolSteps } };
  },

  async settings() {
    const out = {};
    const variants = {
      agentModePlan: { agentMode: 'plan' },
      permissionsDeny: { permissions: { deny: ['command(*)', 'write(*)'] } },
      bogusKey: { thisKeyDoesNotExist: true },
    };
    for (const [name, obj] of Object.entries(variants)) {
      const cwd = tmpDir(`set-${name}`);
      const p = path.join(cwd, 'settings.json');
      fs.writeFileSync(p, JSON.stringify(obj));
      const r = await runAgy(`settings-${name}`, [...BASE, '--settings', p], { cwd, stdinLines: [userLine('Reply with exactly: ok')], timeoutMs: 180000 });
      out[name] = { exit: r.exitCode, authPrompt: !!r.timings.authPrompt, status: r.digest.results[0]?.status, permission_mode: r.digest.init?.permission_mode, stderrTail: r.stderrTail.slice(-400) };
      if (r.timings.authPrompt) { out.stoppedEarly = 'agy asked for sign-in; remaining settings variants skipped'; break; }
    }
    return out;
  },

  async cancel() {
    const r = await runAgy('cancel', [...BASE, '--mode', 'plan'], {
      cwd: tmpDir('cancel'), stdinLines: [userLine('Write a 3000-word essay about the history of bridges.')], keepOpen: true,
      onLine: (ev, _l, api) => { if (ev?.event === 'step_update' && ev.step_update?.text_delta && !api._killed) { api._killed = true; setTimeout(() => api.kill(), 2000); } },
    });
    let leftovers = null;
    if (IS_WIN) leftovers = spawnSync('tasklist', ['/FI', 'IMAGENAME eq agy.exe'], { encoding: 'utf8' }).stdout;
    return { exit: r.exitCode, signal: r.signal, timings: r.timings, leftovers };
  },

  async acp() {
    const dir = path.join(OUT, 'acp');
    fs.mkdirSync(dir, { recursive: true });
    const cwd = tmpDir('acp');
    const log = [];
    const t0 = Date.now();
    return await new Promise((resolve) => {
      const child = spawn(AGY, ['acp'], { cwd, shell: false, windowsHide: true, detached: !IS_WIN });
      let buf = '';
      let stderr = '';
      let nextId = 1;
      const pending = new Map();
      const send = (msg) => { log.push({ t: Date.now() - t0, dir: 'out', msg }); child.stdin.write(JSON.stringify(msg) + '\n'); };
      const request = (method, params) => new Promise((res) => { const id = nextId++; pending.set(id, res); send({ jsonrpc: '2.0', id, method, params }); });
      let finished = false;
      const finish = (extra) => {
        if (finished) return;
        finished = true;
        killTree(child);
        fs.writeFileSync(path.join(dir, 'log.json'), JSON.stringify(log, null, 1));
        fs.writeFileSync(path.join(dir, 'stderr.txt'), stderr);
        resolve({ ...extra, messages: log.length, stderrTail: stderr.slice(-500) });
      };
      const timer = setTimeout(() => finish({ timedOut: true }), 240000);
      child.stderr.on('data', (d) => {
        const s = d.toString('utf8');
        stderr += s;
        if (AUTH_RE.test(s)) { clearTimeout(timer); finish({ authPrompt: true }); }
      });
      child.on('error', (e) => { clearTimeout(timer); finish({ spawnError: e.message }); });
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { log.push({ t: Date.now() - t0, dir: 'in', text: line }); continue; }
          log.push({ t: Date.now() - t0, dir: 'in', msg });
          if (msg.id !== undefined && pending.has(msg.id) && !msg.method) { pending.get(msg.id)(msg); pending.delete(msg.id); }
          else if (msg.method === 'session/request_permission') {
            const opts = msg.params?.options ?? [];
            const reject = opts.find((o) => String(o.kind).startsWith('reject')) ?? opts[opts.length - 1];
            send({ jsonrpc: '2.0', id: msg.id, result: reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } } });
          } else if (msg.method && msg.id !== undefined) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported by probe' } });
          }
        }
      });
      (async () => {
        const init = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agy-relay-probe', version: '0.0.1' } });
        const sess = await request('session/new', { cwd, mcpServers: [] });
        const sessionId = sess.result?.sessionId;
        let prompt = null;
        if (sessionId) prompt = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Reply with exactly: hi' }] });
        clearTimeout(timer);
        finish({ initialize: init.result ?? init.error, sessionNew: sess.result ?? sess.error, promptResult: prompt?.result ?? prompt?.error, totalMs: Date.now() - t0 });
      })().catch((e) => { clearTimeout(timer); finish({ error: String(e) }); });
    });
  },
};

// ---------- main ----------
const order = ['env', 'hello', 'schema', 'writeguard', 'settings', 'bigprompt', 'conversation', 'persistent', 'image', 'rules', 'cancel', 'acp'];
const OPT_IN = new Set(['settings']);
for (const n of [...ONLY, ...SKIP, ...(FROM ? [FROM] : [])]) {
  if (!order.includes(n)) { console.error(`unknown probe: ${n}. Known: ${order.join(', ')}`); process.exit(2); }
}
const fromIdx = FROM ? order.indexOf(FROM) : 0;
summary.selection = { only: ONLY, skip: SKIP, from: FROM || null };
for (const [idx, name] of order.entries()) {
  if (ONLY.length) { if (!ONLY.includes(name)) continue; }
  else if (OPT_IN.has(name) || idx < fromIdx || SKIP.includes(name)) continue;
  process.stdout.write(`[probe] ${name} ... `);
  const t = Date.now();
  try {
    summary.probes[name] = await probes[name]();
    console.log(`done in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  } catch (e) {
    summary.probes[name] = { error: String(e?.stack ?? e) };
    console.log(`ERROR ${e}`);
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
}
summary.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
console.log(`\nResults: ${OUT}\nPlease zip this folder and send it back.`);
