import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, RelayError, responsesErrorCodeFor } from '../../src/types/index.js';

describe('shared types runtime helpers', () => {
  it('defaults keep agy in plan mode, sandboxed, listening on loopback only', () => {
    expect(DEFAULT_CONFIG.agy.mode).toBe('plan');
    expect(DEFAULT_CONFIG.agy.sandbox).toBe(true);
    expect(DEFAULT_CONFIG.listen.host).toBe('127.0.0.1');
    expect(DEFAULT_CONFIG.keepaliveMs).toBeLessThan(15_000);
  });

  it('maps quota errors to rate_limit_exceeded so Codex shows our message', () => {
    expect(responsesErrorCodeFor('quota_exhausted')).toBe('rate_limit_exceeded');
    expect(responsesErrorCodeFor('agy_timeout')).toBe('server_error');
    expect(responsesErrorCodeFor('bad_request')).toBe('invalid_request');
  });

  it('RelayError carries a code', () => {
    const e = new RelayError('auth_required', 'run agy login first');
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('auth_required');
  });
});
