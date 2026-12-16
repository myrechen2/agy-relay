import { describe, expect, it } from 'vitest';
import { listCodexFixtures, loadCodexFixture } from '../kit/fixtures.js';

describe('Codex 0.178.0 fixtures match the shared Responses types', () => {
  const names = listCodexFixtures();

  it('has the five recorded requests', () => {
    expect(names).toHaveLength(5);
  });

  it.each(names)('%s is a streaming /v1/responses request with known item types', (name) => {
    const f = loadCodexFixture(name);
    expect(f.path).toBe('/v1/responses');
    expect(f.body.stream).toBe(true);
    expect(f.body.store).toBe(false);
    expect(typeof f.body.prompt_cache_key).toBe('string');
    const kinds = new Set(f.body.input.map((i) => i.type));
    for (const k of kinds) expect(['message', 'function_call', 'function_call_output']).toContain(k);
    const toolTypes = new Set((f.body.tools ?? []).map((t) => t.type));
    expect(toolTypes).toEqual(new Set(['function', 'namespace', 'web_search']));
  });

  it('view_image output is an array with an input_image data URL', () => {
    const f = loadCodexFixture('05-view_image-followup-with-input_image.json');
    const out = f.body.input.find((i) => i.type === 'function_call_output');
    expect(out).toBeDefined();
    const parts = (out as { output: unknown }).output as { type: string; image_url: string }[];
    expect(parts[0]?.type).toBe('input_image');
    expect(parts[0]?.image_url.startsWith('data:image/png;base64,')).toBe(true);
  });
});
