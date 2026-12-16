/** Isolation and auditing of agy (M6). See docs/adr/ADR-003-agy-isolation.md. */
import type { AgyEvent } from './agy.js';

export interface Isolation {
  /** e.g. %LOCALAPPDATA%\agy-relay\ws\<sessionKey>. Contains only files the relay put there. */
  cwd: string;
  settingsPath: string;
  dispose(): Promise<void>;
}

export type GuardVerdict = { ok: true } | { ok: false; reason: string; severity: 'warn' | 'abort' };

export interface Guard {
  prepare(sessionKey: string): Promise<Isolation>;
  /** Called for every agy event. */
  audit(e: AgyEvent): GuardVerdict;
}
