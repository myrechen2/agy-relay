/** Loads recorded Codex requests from docs/fixtures so codec/prompt tests use real traffic. */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResponsesRequest } from '../../src/types/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CODEX_FIXTURE_DIR = path.resolve(here, '../../docs/fixtures/codex-0.178');

export interface CodexFixture {
  name: string;
  path: string;
  headers: Record<string, string>;
  body: ResponsesRequest;
}

export function listCodexFixtures(): string[] {
  return readdirSync(CODEX_FIXTURE_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
}

export function loadCodexFixture(name: string): CodexFixture {
  const raw = JSON.parse(readFileSync(path.join(CODEX_FIXTURE_DIR, name), 'utf8')) as {
    path: string;
    headers: Record<string, string>;
    body: ResponsesRequest;
  };
  return { name, ...raw };
}
