/**
 * Test-side API for fake-agy (task T2). Tests that need agy use this instead of the real CLI.
 *
 *   const fake = createFakeAgy('single-tool-call');           // a file in test/fixtures/agy/synthetic/
 *   const backend = new OneShotBackend(fake.backendOptions()); // spawns `node fake-agy.mjs ...`
 *   ...
 *   fake.records()   // what each invocation received: argv, cwd, stdin
 *   await fake.cleanup();
 *
 * Scenario format: test/kit/fake-agy/README.md.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './temp-dir.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_AGY_SCRIPT = path.join(here, 'fake-agy', 'fake-agy.mjs');
export const FAKE_AGY_CMD = path.join(here, 'fake-agy', 'fake-agy.cmd');
export const SYNTHETIC_SCENARIO_DIR = path.resolve(here, '../fixtures/agy/synthetic');

export type FakeAgyStep =
  | { event: unknown }
  | { raw: string }
  | { stderr: string }
  | { sleepMs: number }
  | { spawnGrandchild: true }
  | { hang: true };

export interface FakeAgyRun {
  description?: string;
  /** 'eof' (default): read stdin until it is closed before running the steps. 'none': ignore stdin. */
  stdin?: 'eof' | 'none';
  steps: FakeAgyStep[];
  exitCode?: number;
}

/** One step of a fake ACP prompt turn (`agy acp`). Strings may use {{prompt}}, {{cwd}}, {{sessionId}}. */
export type FakeAcpStep =
  | { update: Record<string, unknown> }
  | { requestPermission: { toolCall: Record<string, unknown>; options: Record<string, unknown>[] } }
  | { sleepMs: number }
  | { stderr: string }
  | { exit: number }
  | { hang: true }
  | { error: { code: number; message: string } }
  | { result: Record<string, unknown> };

export interface FakeAcpTurn {
  steps: FakeAcpStep[];
  /** Keep going after session/cancel (simulates an agent that does not honour it). */
  ignoreCancel?: boolean;
}

/** The fake `agy acp` agent. The n-th session/prompt plays turns[n]; the last one repeats. */
export interface FakeAcpScenario {
  turns?: FakeAcpTurn[];
  /** stderr lines written at start-up (e.g. the browser-login prompt). */
  startStderr?: string[];
  exitOnStart?: number;
  hangOnStart?: boolean;
  /** Per-method overrides: a fixed result, an error, or a delay. */
  methods?: Record<string, { result?: unknown; error?: { code: number; message: string }; sleepMs?: number }>;
}

export interface FakeAcpSessionRecord {
  sessionId: string;
  cwd: string;
  mcpServers: unknown;
  calls: { method: string; params: Record<string, unknown> }[];
  permissionAnswers: unknown[];
}

export interface FakeAgyScenario extends Partial<FakeAgyRun> {
  acp?: FakeAcpScenario;
  /** One entry per main invocation (the n-th run uses runs[n], the last entry repeats). */
  runs?: FakeAgyRun[];
  /** Overrides for `agy models`, `agy usage`, ... */
  subcommands?: Record<string, FakeAgyRun>;
}

export interface FakeAgyRecord {
  pid: number;
  argv: string[];
  cwd: string;
  subcommand: string | null;
  startedAt: number;
  stdin: string | null;
  stdinClosed: boolean;
  stdinLines: string[];
  runIndex: number | null;
  grandchildPids: number[];
  finishedAt: number | null;
  exitCode: number | null;
  /** `agy acp` only: every JSON-RPC message received, and the sessions created. */
  acp?: { received: Record<string, unknown>[]; sessions: FakeAcpSessionRecord[] };
}

export interface FakeAgy {
  /** Executable to spawn (the current Node binary). */
  command: string;
  /** Arguments to put before agy's own arguments (the fake-agy script). */
  prefixArgs: string[];
  env: Record<string, string>;
  recordDir: string;
  scenarioPath: string | undefined;
  /** Options for `new OneShotBackend(...)`. */
  backendOptions(): { agyPath: string; prefixArgs: string[]; env: Record<string, string> };
  /** All invocation records, in start order. */
  records(): FakeAgyRecord[];
  /** Waits until `n` invocations have recorded something. */
  waitForRecords(n: number, timeoutMs?: number): Promise<FakeAgyRecord[]>;
  cleanup(): Promise<void>;
}

/** Names (without .json) of the scenarios in test/fixtures/agy/synthetic/. */
export function listSyntheticScenarios(): string[] {
  return readdirSync(SYNTHETIC_SCENARIO_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

export function syntheticScenarioPath(name: string): string {
  return path.join(SYNTHETIC_SCENARIO_DIR, name.endsWith('.json') ? name : `${name}.json`);
}

/**
 * @param scenario a synthetic scenario name, an absolute path to a scenario file, an inline scenario, or
 *   undefined for the built-in echo scenario.
 */
export function createFakeAgy(scenario?: string | FakeAgyScenario): FakeAgy {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fake-agy-'));
  const recordDir = path.join(root, 'records');
  let scenarioPath: string | undefined;
  if (typeof scenario === 'string') {
    scenarioPath = path.isAbsolute(scenario) ? scenario : syntheticScenarioPath(scenario);
    if (!existsSync(scenarioPath)) throw new Error(`fake-agy scenario not found: ${scenarioPath}`);
  } else if (scenario) {
    scenarioPath = path.join(root, 'scenario.json');
    writeFileSync(scenarioPath, JSON.stringify(scenario));
  }
  const env: Record<string, string> = { FAKE_AGY_RECORD_DIR: recordDir };
  if (scenarioPath) env.FAKE_AGY_SCENARIO = scenarioPath;

  const records = (): FakeAgyRecord[] => {
    if (!existsSync(recordDir)) return [];
    const out: FakeAgyRecord[] = [];
    for (const f of readdirSync(recordDir)) {
      if (!/^invocation-\d+\.json$/.test(f)) continue;
      const text = readFileSync(path.join(recordDir, f), 'utf8');
      if (!text) continue; // claimed but not written yet
      try {
        out.push(JSON.parse(text) as FakeAgyRecord);
      } catch {
        // being rewritten right now; the caller can poll again
      }
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  };

  return {
    command: process.execPath,
    prefixArgs: [FAKE_AGY_SCRIPT],
    env,
    recordDir,
    scenarioPath,
    backendOptions: () => ({ agyPath: process.execPath, prefixArgs: [FAKE_AGY_SCRIPT], env: { ...env } }),
    records,
    async waitForRecords(n, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const r = records();
        if (r.length >= n || Date.now() > deadline) return r;
        await sleep(20);
      }
    },
    async cleanup() {
      for (const r of records()) for (const pid of [r.pid, ...r.grandchildPids]) killQuietly(pid);
      await removeTempDir(root);
    },
  };
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Polls until the process is gone. Returns false if it is still alive after `timeoutMs`. */
export async function waitForProcessExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
