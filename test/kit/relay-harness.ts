/**
 * Starts a real agy-relay HTTP server on a free loopback port with fake-agy as its backend (task T11).
 *
 *   const h = await startRelay({ scenario: 'single-tool-call' });
 *   const res = await h.post(codexBody());            // SSE events, parsed
 *   h.fake.records()                                   // what fake-agy received
 *   await h.close();
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpBackend, OneShotBackend } from '../../src/backend/index.js';
import { assertSafeAgyArgs } from '../../src/guard/index.js';
import { listen } from '../../src/http/index.js';
import type { RunningServer } from '../../src/http/index.js';
import type { Recorder } from '../../src/core/index.js';
import { DEFAULT_CONFIG } from '../../src/types/index.js';
import type { RelayConfig, ResponsesStreamEvent } from '../../src/types/index.js';
import { createFakeAgy } from './fake-agy.js';
import { removeTempDir } from './temp-dir.js';
import type { FakeAgy, FakeAgyRecord, FakeAgyScenario } from './fake-agy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CODEX_FIXTURE_DIR = path.resolve(here, '../../docs/fixtures/codex-0.178');
export const TEST_KEY = 'test-relay-key-0123456789abcdef';

export interface LogEntry {
  level: string;
  msg: string;
  fields: Record<string, unknown>;
}

export interface RelayHarness {
  server: RunningServer;
  fake: FakeAgy;
  config: RelayConfig;
  workspaceRoot: string;
  logs: LogEntry[];
  /** fake-agy records of turn runs only (not `agy login --status` / `models` / `usage`). */
  runs(): FakeAgyRecord[];
  /** Waits until `n` turn runs have started. */
  waitForRuns(n: number, timeoutMs?: number): Promise<FakeAgyRecord[]>;
  /** POST /v1/responses and read the whole SSE stream. */
  post(
    body: unknown,
    init?: { key?: string | null; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<SseResult>;
  /** Raw fetch against the relay with the test key. */
  fetch(pathname: string, init?: RequestInit & { key?: string | null }): Promise<Response>;
  close(): Promise<void>;
}

export interface SseResult {
  status: number;
  headers: Headers;
  /** Parsed events (empty for non-SSE responses). */
  events: ResponsesStreamEvent[];
  /** Body text, for non-SSE responses. */
  text: string;
}

export interface HarnessOptions {
  scenario?: string | FakeAgyScenario;
  config?: Partial<Omit<RelayConfig, 'agy' | 'contract' | 'guard'>> & {
    agy?: Partial<RelayConfig['agy']>;
    contract?: Partial<RelayConfig['contract']>;
    guard?: Partial<RelayConfig['guard']>;
  };
  recorder?: Recorder;
}

/** A Codex request body from docs/fixtures/codex-0.178 (default: the first-turn request). */
export function codexBody(name = '01-first-turn-request.json'): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(path.join(CODEX_FIXTURE_DIR, name), 'utf8')) as {
    body: Record<string, unknown>;
  };
  return raw.body;
}

/** Headers Codex sends, from the same fixture, minus authorization. */
export function codexHeaders(name = '01-first-turn-request.json'): Record<string, string> {
  const raw = JSON.parse(readFileSync(path.join(CODEX_FIXTURE_DIR, name), 'utf8')) as {
    headers: Record<string, string>;
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.headers)) {
    if (!['authorization', 'content-length', 'host', 'accept-encoding'].includes(k.toLowerCase())) out[k] = v;
  }
  return out;
}

export function parseSse(text: string): ResponsesStreamEvent[] {
  const events: ResponsesStreamEvent[] = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    if (data) events.push(JSON.parse(data) as ResponsesStreamEvent);
  }
  return events;
}

export async function startRelay(opts: HarnessOptions = {}): Promise<RelayHarness> {
  const fake = createFakeAgy(opts.scenario);
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-ws-'));
  const c = opts.config ?? {};
  const config: RelayConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    ...c,
    listen: { host: '127.0.0.1', port: 0 },
    agy: { ...DEFAULT_CONFIG.agy, timeoutMs: 20_000, ...c.agy },
    contract: { ...DEFAULT_CONFIG.contract, ...c.contract },
    guard: { ...DEFAULT_CONFIG.guard, ...c.guard },
    workspaceRoot,
  };
  const logs: LogEntry[] = [];
  const mk =
    (level: string) =>
    (msg: string, fields: Record<string, unknown> = {}) => {
      logs.push({ level, msg, fields });
    };
  const logger = { debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') };
  const backend =
    config.agy.backend === 'acp'
      ? new AcpBackend({
          ...fake.backendOptions(),
          checkArgs: assertSafeAgyArgs,
          killGraceMs: 500,
          cancelGraceMs: 1_000,
        })
      : new OneShotBackend({
          ...fake.backendOptions(),
          extraArgs: config.agy.extraArgs,
          checkArgs: assertSafeAgyArgs,
          postResultGraceMs: 2_000,
          killGraceMs: 500,
        });
  const server = await listen({
    config,
    apiKey: TEST_KEY,
    logger,
    backend,
    port: 0,
    ...(opts.recorder ? { recorder: opts.recorder } : {}),
  });

  const doFetch = (pathname: string, init: RequestInit & { key?: string | null } = {}) => {
    const { key, ...rest } = init;
    const headers = new Headers(rest.headers);
    const k = key === undefined ? TEST_KEY : key;
    if (k !== null) headers.set('authorization', `Bearer ${k}`);
    return fetch(server.url + pathname, { ...rest, headers });
  };

  const runs = () => fake.records().filter((r) => r.subcommand === null);
  return {
    server,
    fake,
    config,
    workspaceRoot,
    logs,
    runs,
    async waitForRuns(n, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const r = runs();
        if (r.length >= n || Date.now() > deadline) return r;
        await new Promise((res) => setTimeout(res, 20));
      }
    },
    fetch: doFetch,
    async post(body, init = {}) {
      const res = await doFetch('/v1/responses', {
        method: 'POST',
        key: init.key,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...init.headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
        ...(init.signal ? { signal: init.signal } : {}),
      });
      const text = await res.text();
      const isSse = (res.headers.get('content-type') ?? '').startsWith('text/event-stream');
      return { status: res.status, headers: res.headers, events: isSse ? parseSse(text) : [], text };
    },
    async close() {
      await server.close();
      await fake.cleanup();
      await removeTempDir(workspaceRoot);
    },
  };
}
