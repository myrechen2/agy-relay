/** T14: record a request, then replay the recording through a fresh relay and get the same answer. */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileRecorder, readRecording } from '../../src/ops/index.js';
import type { OutputItem, ResponsesStreamEvent } from '../../src/types/index.js';
import { TEST_KEY, codexBody, codexHeaders, startRelay } from '../kit/relay-harness.js';
import type { RelayHarness } from '../kit/relay-harness.js';
import { scenarioFromRecording } from '../kit/replay.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

async function relay(opts: Parameters<typeof startRelay>[0]): Promise<RelayHarness> {
  const h = await startRelay(opts);
  cleanup.push(() => h.close());
  return h;
}

/** Output items without the generated ids, for comparing two runs. */
function items(events: ResponsesStreamEvent[]): unknown[] {
  return events
    .flatMap((e) => (e.type === 'response.output_item.done' ? [e.item] : []))
    .map((i: OutputItem) =>
      i.type === 'function_call'
        ? { type: i.type, name: i.name, arguments: i.arguments }
        : { type: i.type, content: i.content },
    );
}

describe('record and replay', () => {
  it('records prompts, agy events and SSE, without the key, and replays to the same output', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-rec-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const recorder = createFileRecorder(dir, { secrets: [TEST_KEY] });

    const h1 = await relay({ scenario: 'contract-retry', recorder });
    const first = await h1.post(codexBody(), { headers: codexHeaders() });
    expect(first.events.at(-1)?.type).toBe('response.completed');

    const [reqDir] = readdirSync(dir);
    const full = path.join(dir, reqDir!);
    for (const f of [
      'request.json',
      'prompt-1.txt',
      'prompt-2.txt',
      'agy-1.ndjson',
      'agy-2.ndjson',
      'sse.ndjson',
      'outcome.json',
    ]) {
      expect(existsSync(path.join(full, f)), f).toBe(true);
    }
    const allText = readdirSync(full)
      .map((f) => readFileSync(path.join(full, f), 'utf8'))
      .join('\n');
    expect(allText).not.toContain(TEST_KEY);

    const rec = readRecording(full);
    expect(rec.prompts).toHaveLength(2);
    expect(rec.prompts[1]).toContain('<repair_note>');
    expect(rec.attempts[0]![0]).toMatchObject({ event: 'init' });
    expect(rec.sse[0]!.type).toBe('response.created');
    expect(rec.outcome).toMatchObject({ status: 'completed', attempts: 2 });

    const h2 = await relay({ scenario: scenarioFromRecording(rec) });
    const replayed = await h2.post(rec.request.body);
    expect(items(replayed.events)).toEqual(items(first.events));
    expect(h2.runs()).toHaveLength(2);
    // the replayed prompts are byte-identical to the recorded ones
    const prompts = h2
      .runs()
      .map((r) => (JSON.parse(r.stdinLines[0]!) as { message: { content: string } }).message.content);
    expect(prompts).toEqual(rec.prompts);
  });

  it('config.record.enabled turns recording on in the server', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-rec-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const h = await relay({ scenario: 'text-answer', config: { record: { enabled: true, dir } } });
    await h.post(codexBody());
    expect(readdirSync(dir)).toHaveLength(1);
    expect(h.logs.some((l) => l.msg.startsWith('record mode is on'))).toBe(true);
  });
});
