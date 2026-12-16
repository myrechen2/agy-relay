import { createHash } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line (e.g. requestId, sessionKey). */
  child(fields: LogFields): Logger;
  /** Redacts this exact value wherever it appears from now on (e.g. the relay key). */
  addSecret(value: string): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** When false (default), prompt-like fields are logged as length + hash only (design §6.11). */
  logPrompts?: boolean;
  /** Receives one JSON line per entry, without the trailing newline. Defaults to stderr. */
  sink?: (line: string) => void;
  now?: () => Date;
  secrets?: string[];
}

export const REDACTED = '[REDACTED]';

/** Header and field names whose values are always secret. Compared case-insensitively. */
const SECRET_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'api_key',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'password',
  'secret',
  'client_secret',
]);

/** Fields that carry prompt or conversation text. */
const PROMPT_KEYS = new Set([
  'prompt',
  'prompttext',
  'instructions',
  'input',
  'systemtexts',
  'turns',
  'response',
  'raw',
]);

const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

export function promptDigest(value: unknown): { redacted: true; length: number; sha256: string } {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return {
    redacted: true,
    length: text.length,
    sha256: createHash('sha256').update(text).digest('hex').slice(0, 16),
  };
}

export interface RedactOptions {
  logPrompts: boolean;
  secrets: readonly string[];
}

/** Returns a JSON-safe copy with secrets removed and, unless logPrompts, prompt text digested. */
export function redact(value: unknown, o: RedactOptions): unknown {
  const seen = new WeakSet<object>();
  const scrub = (s: string) => {
    let out = s.replace(BEARER, `$1 ${REDACTED}`);
    for (const secret of o.secrets) if (secret) out = out.split(secret).join(REDACTED);
    return out;
  };
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return scrub(v);
    if (typeof v === 'bigint') return v.toString();
    if (v === null || typeof v !== 'object') return typeof v === 'function' ? undefined : v;
    if (seen.has(v)) return '[Circular]';
    if (depth > 8) return '[Truncated]';
    seen.add(v);
    if (v instanceof Error) {
      const e = v as Error & { code?: unknown };
      return walk({ name: e.name, message: e.message, code: e.code, stack: e.stack }, depth + 1);
    }
    if (v instanceof Headers) return walk(Object.fromEntries(v.entries()), depth + 1);
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(v)) {
      const lk = k.toLowerCase();
      if (SECRET_KEYS.has(lk)) out[k] = REDACTED;
      else if (!o.logPrompts && PROMPT_KEYS.has(lk) && inner !== undefined && inner !== null) {
        out[k] = promptDigest(inner);
      } else out[k] = walk(inner, depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const sink = opts.sink ?? ((line: string) => process.stderr.write(line + '\n'));
  const now = opts.now ?? (() => new Date());
  const secrets = [...(opts.secrets ?? [])];
  const logPrompts = opts.logPrompts ?? false;

  const make = (base: LogFields): Logger => {
    const write = (level: LogLevel, msg: string, fields?: LogFields) => {
      if (ORDER[level] < min) return;
      const entry = redact({ ...base, ...fields }, { logPrompts, secrets }) as LogFields;
      const msgText = redact(msg, { logPrompts: true, secrets }) as string;
      try {
        sink(JSON.stringify({ ts: now().toISOString(), level, msg: msgText, ...entry }));
      } catch {
        // Logging must never take the relay down.
      }
    };
    return {
      debug: (m, f) => write('debug', m, f),
      info: (m, f) => write('info', m, f),
      warn: (m, f) => write('warn', m, f),
      error: (m, f) => write('error', m, f),
      child: (fields) => make({ ...base, ...fields }),
      addSecret: (value) => {
        if (value && !secrets.includes(value)) secrets.push(value);
      },
    };
  };
  return make({});
}
