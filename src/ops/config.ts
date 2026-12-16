import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { RelayConfig } from '../types/index.js';
import { DEFAULT_CONFIG } from '../types/index.js';

export const CONFIG_FILE_NAME = 'agy-relay.config.json';

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[], source?: string) {
    super(`invalid agy-relay config${source ? ` (${source})` : ''}:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
/**
 * Never allowed in agy.extraArgs (CLAUDE.md, ADR-000/003), plus the flags the guard owns. The guard
 * re-checks the final argv at spawn time (assertSafeAgyArgs); this is the early, friendlier error.
 */
const FORBIDDEN_EXTRA_ARGS = [
  '--dangerously-skip-permissions',
  '-p',
  '--print',
  '--prompt',
  '--add-dir',
  '--mode',
  '--sandbox',
  '--settings',
  '--remote-agent',
  '--remote-control',
  '--disable-slash-commands',
];

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge for plain objects; arrays and scalars replace. `models` merges per alias. */
export function mergeConfig(base: RelayConfig, patch: unknown): RelayConfig {
  const merge = (a: unknown, b: unknown): unknown => {
    if (!isObj(a) || !isObj(b)) return b === undefined ? a : b;
    const out: Json = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = merge(a[k], v);
    return out;
  };
  return merge(structuredClone(base), patch) as RelayConfig;
}

/** Checks a merged config. Unknown keys are errors so typos do not silently fall back to defaults. */
export function validateConfig(cfg: unknown): string[] {
  const problems: string[] = [];
  const err = (p: string, msg: string) => problems.push(`${p}: ${msg}`);

  const checkKeys = (obj: unknown, ref: Json, at: string, optional: string[] = []) => {
    if (!isObj(obj)) {
      err(at || '(root)', 'must be an object');
      return false;
    }
    for (const k of Object.keys(obj)) {
      if (!(k in ref) && !optional.includes(k)) err(at ? `${at}.${k}` : k, 'unknown setting');
    }
    return true;
  };
  const int = (v: unknown, at: string, min: number, max = Number.MAX_SAFE_INTEGER) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      err(at, `must be an integer between ${min} and ${max}`);
    }
  };
  const str = (v: unknown, at: string) => {
    if (typeof v !== 'string' || v.length === 0) err(at, 'must be a non-empty string');
  };
  const bool = (v: unknown, at: string) => {
    if (typeof v !== 'boolean') err(at, 'must be true or false');
  };
  const strArray = (v: unknown, at: string) => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) err(at, 'must be an array of strings');
  };

  const d = DEFAULT_CONFIG as unknown as Json;
  if (!checkKeys(cfg, d, '', ['workspaceRoot'])) return problems;
  const c = cfg as Json;

  if (checkKeys(c.listen, d.listen as Json, 'listen')) {
    const l = c.listen as Json;
    if (typeof l.host !== 'string' || !LOOPBACK.has(l.host)) {
      err('listen.host', 'must be a loopback address (127.0.0.1, ::1 or localhost); the relay is local-only');
    }
    int(l.port, 'listen.port', 1, 65535);
  }
  if (typeof c.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.apiKeyEnv)) {
    err('apiKeyEnv', 'must be an environment variable name');
  }
  if (checkKeys(c.agy, d.agy as Json, 'agy')) {
    const a = c.agy as Json;
    str(a.path, 'agy.path');
    if (a.backend !== 'oneshot' && a.backend !== 'acp') err('agy.backend', 'must be "oneshot" or "acp"');
    if (a.mode !== 'plan' && a.mode !== 'default') err('agy.mode', 'must be "plan" or "default"');
    bool(a.sandbox, 'agy.sandbox');
    int(a.timeoutMs, 'agy.timeoutMs', 1000);
    strArray(a.extraArgs, 'agy.extraArgs');
    if (Array.isArray(a.extraArgs)) {
      for (const arg of a.extraArgs) {
        const name = typeof arg === 'string' ? arg.split('=')[0] : '';
        if (name && FORBIDDEN_EXTRA_ARGS.includes(name)) err('agy.extraArgs', `${name} is not allowed`);
      }
    }
  }
  if (!isObj(c.models)) err('models', 'must be an object');
  else {
    for (const [alias, m] of Object.entries(c.models)) {
      const at = `models.${alias}`;
      if (!isObj(m)) {
        err(at, 'must be an object');
        continue;
      }
      for (const k of Object.keys(m))
        if (k !== 'agyModel' && k !== 'effort') err(`${at}.${k}`, 'unknown setting');
      str(m.agyModel, `${at}.agyModel`);
      if (m.effort !== undefined && !EFFORTS.includes(m.effort as string)) {
        err(`${at}.effort`, `must be one of ${EFFORTS.join(', ')}`);
      }
    }
  }
  if (checkKeys(c.tools, d.tools as Json, 'tools')) strArray((c.tools as Json).allow, 'tools.allow');
  if (checkKeys(c.contract, d.contract as Json, 'contract')) {
    const k = c.contract as Json;
    int(k.maxRetries, 'contract.maxRetries', 0, 5);
    int(k.toolResultMaxBytes, 'contract.toolResultMaxBytes', 1024);
  }
  if (checkKeys(c.guard, d.guard as Json, 'guard')) {
    const g = (c.guard as Json).onToolUse;
    if (g !== 'warn' && g !== 'abort') err('guard.onToolUse', 'must be "warn" or "abort"');
  }
  int(c.concurrency, 'concurrency', 1, 16);
  int(c.queueTimeoutMs, 'queueTimeoutMs', 0);
  int(c.keepaliveMs, 'keepaliveMs', 1000, 14_000); // Codex idle timer needs an event at least every 15 s
  if (checkKeys(c.record, d.record as Json, 'record')) {
    bool((c.record as Json).enabled, 'record.enabled');
    str((c.record as Json).dir, 'record.dir');
  }
  bool(c.logPrompts, 'logPrompts');
  if (c.workspaceRoot !== undefined) str(c.workspaceRoot, 'workspaceRoot');
  return problems;
}

export interface LoadConfigOptions {
  /** Explicit --config path; must exist. */
  file?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Checked for config.json when no other file is found. */
  stateDir?: string;
  /** Highest-priority overrides, e.g. from CLI flags. */
  overrides?: unknown;
}

export interface LoadedConfig {
  config: RelayConfig;
  /** Path of the file used, or undefined when running on defaults. */
  source?: string;
}

function findConfigFile(o: LoadConfigOptions, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const explicit = o.file ?? env.AGY_RELAY_CONFIG;
  if (explicit) {
    const p = path.resolve(cwd, explicit);
    if (!existsSync(p)) throw new ConfigError([`config file not found: ${p}`]);
    return p;
  }
  const candidates = [path.join(cwd, CONFIG_FILE_NAME)];
  if (o.stateDir) candidates.push(path.join(o.stateDir, 'config.json'));
  return candidates.find((p) => existsSync(p));
}

function envOverrides(env: NodeJS.ProcessEnv): { patch: Json; problems: string[] } {
  const patch: Json = {};
  const problems: string[] = [];
  const set = (keys: string[], value: unknown) => {
    let o = patch;
    for (const k of keys.slice(0, -1)) o = (o[k] ??= {}) as Json;
    o[keys[keys.length - 1] as string] = value;
  };
  if (env.AGY_RELAY_HOST) set(['listen', 'host'], env.AGY_RELAY_HOST);
  if (env.AGY_RELAY_PORT) {
    const n = Number(env.AGY_RELAY_PORT);
    if (Number.isNaN(n)) problems.push(`AGY_RELAY_PORT: not a number: ${env.AGY_RELAY_PORT}`);
    else set(['listen', 'port'], n);
  }
  if (env.AGY_RELAY_AGY_PATH) set(['agy', 'path'], env.AGY_RELAY_AGY_PATH);
  if (env.AGY_RELAY_WORKSPACE_ROOT) set(['workspaceRoot'], env.AGY_RELAY_WORKSPACE_ROOT);
  if (env.AGY_RELAY_LOG_PROMPTS) {
    const v = env.AGY_RELAY_LOG_PROMPTS.toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) set(['logPrompts'], true);
    else if (['0', 'false', 'no', 'off'].includes(v)) set(['logPrompts'], false);
    else problems.push(`AGY_RELAY_LOG_PROMPTS: expected true/false, got ${env.AGY_RELAY_LOG_PROMPTS}`);
  }
  return { patch, problems };
}

/** Relative paths in a config file are relative to that file, not to the process cwd. */
function resolvePaths(cfg: RelayConfig, baseDir: string): RelayConfig {
  const out = structuredClone(cfg);
  out.record.dir = path.resolve(baseDir, out.record.dir);
  if (out.workspaceRoot) out.workspaceRoot = path.resolve(baseDir, out.workspaceRoot);
  const p = out.agy.path;
  if ((p.includes('/') || p.includes('\\')) && !path.isAbsolute(p)) out.agy.path = path.resolve(baseDir, p);
  return out;
}

/** defaults < config file < AGY_RELAY_* env vars < overrides. Throws ConfigError with every problem. */
export function loadConfig(o: LoadConfigOptions = {}): LoadedConfig {
  const cwd = o.cwd ?? process.cwd();
  const env = o.env ?? process.env;
  const source = findConfigFile(o, cwd, env);
  let fromFile: unknown = {};
  if (source) {
    try {
      fromFile = JSON.parse(readFileSync(source, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new ConfigError([`cannot parse JSON: ${(e as Error).message}`], source);
    }
    if (!isObj(fromFile)) throw new ConfigError(['top level must be a JSON object'], source);
  }
  const fileProblems = validateConfig(mergeConfig(DEFAULT_CONFIG, fromFile));
  if (fileProblems.length > 0) throw new ConfigError(fileProblems, source);

  let config = resolvePaths(mergeConfig(DEFAULT_CONFIG, fromFile), source ? path.dirname(source) : cwd);
  const { patch, problems: envProblems } = envOverrides(env);
  config = mergeConfig(config, patch);
  if (o.overrides !== undefined) config = mergeConfig(config, o.overrides);
  const problems = [...envProblems, ...validateConfig(config)];
  if (problems.length > 0) throw new ConfigError(problems, 'environment or command line');
  config = resolvePaths(config, cwd); // env/CLI paths are relative to cwd; already-absolute ones stay
  return source ? { config, source } : { config };
}
