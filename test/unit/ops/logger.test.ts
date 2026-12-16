import { describe, expect, it } from 'vitest';
import { createLogger, promptDigest, redact, REDACTED } from '../../../src/ops/index.js';

function capture(opts: Parameters<typeof createLogger>[0] = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    now: () => new Date('2026-12-16T00:00:00Z'),
    ...opts,
    sink: (l) => lines.push(l),
  });
  return { logger, lines, parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('logger redaction', () => {
  it('never writes the authorization header, whatever its case or container', () => {
    const { logger, lines } = capture({ level: 'debug' });
    logger.info('request', {
      headers: { Authorization: 'Bearer sk-local-123456789', 'session-id': 's1' },
      list: [{ authorization: 'Bearer abc' }],
      fetchHeaders: new Headers({ authorization: 'Bearer fromHeaders' }),
    });
    const out = lines.join('\n');
    expect(out).not.toMatch(/sk-local-123456789|abc"|fromHeaders/);
    expect(out).toContain('"session-id":"s1"');
    expect(out).toContain(REDACTED);
  });

  it('scrubs bearer tokens and registered secrets from free text, including the message', () => {
    const { logger, lines } = capture({ secrets: ['relay-key-0123456789'] });
    logger.addSecret('later-secret-abcdef');
    logger.warn('got Bearer zzz.yyy and relay-key-0123456789', { note: 'echo later-secret-abcdef' });
    const out = lines.join('\n');
    expect(out).not.toMatch(/zzz\.yyy|relay-key-0123456789|later-secret-abcdef/);
  });

  it('logs prompts as length + hash unless logPrompts is on', () => {
    const { logger, parsed } = capture();
    logger.info('agy run', { prompt: 'secret code here', instructions: ['a'], promptBytes: 16 });
    const [entry] = parsed();
    expect(entry?.prompt).toEqual(promptDigest('secret code here'));
    expect(JSON.stringify(entry)).not.toContain('secret code here');
    expect(entry?.promptBytes).toBe(16);

    const on = capture({ logPrompts: true });
    on.logger.info('agy run', { prompt: 'secret code here' });
    expect(on.parsed()[0]?.prompt).toBe('secret code here');
  });

  it('still removes secrets inside prompts when logPrompts is on', () => {
    const { logger, lines } = capture({ logPrompts: true });
    logger.info('x', { prompt: 'curl -H "Authorization: Bearer leak123"' });
    expect(lines[0]).not.toContain('leak123');
  });
});

describe('logger behaviour', () => {
  it('writes JSON lines with ts, level and msg, filtered by level', () => {
    const { logger, parsed } = capture({ level: 'warn' });
    logger.debug('d');
    logger.info('i');
    logger.warn('w', { n: 1 });
    logger.error('e');
    expect(parsed()).toEqual([
      { ts: '2026-12-16T00:00:00.000Z', level: 'warn', msg: 'w', n: 1 },
      { ts: '2026-12-16T00:00:00.000Z', level: 'error', msg: 'e' },
    ]);
  });

  it('child loggers add fields and share secrets', () => {
    const { logger, parsed } = capture();
    const child = logger.child({ requestId: 'r1' });
    logger.addSecret('shared-secret-xyz');
    child.info('hello shared-secret-xyz', { turn: 2 });
    expect(parsed()[0]).toMatchObject({ requestId: 'r1', turn: 2, msg: `hello ${REDACTED}` });
  });

  it('serialises errors, cycles and bigints without throwing', () => {
    const { logger, parsed } = capture();
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const err = Object.assign(new Error('boom'), { code: 'agy_failed' });
    logger.error('failed', { error: err, cyclic, big: 10n });
    const [entry] = parsed();
    expect(entry?.error).toMatchObject({ name: 'Error', message: 'boom', code: 'agy_failed' });
    expect(entry?.cyclic).toEqual({ a: 1, self: '[Circular]' });
    expect(entry?.big).toBe('10');
  });

  it('survives a throwing sink', () => {
    const logger = createLogger({
      sink: () => {
        throw new Error('disk full');
      },
    });
    expect(() => logger.error('x')).not.toThrow();
  });
});

describe('redact', () => {
  it('is pure and does not mutate its input', () => {
    const input = { authorization: 'Bearer x', nested: { token: 't' } };
    redact(input, { logPrompts: false, secrets: [] });
    expect(input.authorization).toBe('Bearer x');
  });
});
