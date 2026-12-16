import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RelayConfig } from '../types/index.js';

export const KEY_FILE_NAME = 'relay-key';
const MIN_KEY_LENGTH = 16;

export interface ApiKey {
  key: string;
  /** env: from config.apiKeyEnv; file: saved earlier; generated: new this run (first run). */
  source: 'env' | 'file' | 'generated';
  path?: string;
}

export function generateKey(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The shared local key Codex sends as `Authorization: Bearer`. Taken from the env var named by
 * config.apiKeyEnv; otherwise read from (or generated into) <stateDir>/relay-key, so the value Codex
 * was configured with keeps working across restarts.
 */
export function resolveApiKey(config: RelayConfig, env: NodeJS.ProcessEnv, stateDir: string): ApiKey {
  const fromEnv = env[config.apiKeyEnv]?.trim();
  if (fromEnv) {
    if (fromEnv.length < MIN_KEY_LENGTH) {
      throw new Error(`${config.apiKeyEnv} is set but shorter than ${MIN_KEY_LENGTH} characters`);
    }
    return { key: fromEnv, source: 'env' };
  }
  const file = path.join(stateDir, KEY_FILE_NAME);
  if (existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= MIN_KEY_LENGTH) return { key: saved, source: 'file', path: file };
  }
  const key = generateKey();
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(file, key + '\n', { mode: 0o600 });
  return { key, source: 'generated', path: file };
}
