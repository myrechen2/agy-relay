import { describe, expect, it } from 'vitest';
import {
  buildModelCatalog,
  displayName,
  groupAgyModels,
  KNOWN_AGY_MODELS,
} from '../../../src/ops/codex-catalog.js';
import { CODEX_BASE_INSTRUCTIONS } from '../../../src/ops/codex-base-instructions.js';

describe('Codex model catalog', () => {
  it('groups agy ids into families with their levels, dropping ids without a level', () => {
    expect(groupAgyModels(['b-high', 'a-low', 'b-low', 'orchestrator', 'a-xhigh', 'a-medium'])).toEqual([
      { family: 'b', levels: ['low', 'high'] },
      { family: 'a', levels: ['low', 'medium', 'xhigh'] },
    ]);
  });

  it('names families for display', () => {
    expect(displayName('gemini-4-hydrogen')).toBe('Gemini 4 Hydrogen');
    expect(displayName('claude-opus-5-5')).toBe('Claude Opus 5.5');
  });

  it('lists the default model first with its own level as the default effort', () => {
    const c = buildModelCatalog(KNOWN_AGY_MODELS, 'gemini-4-neon-high');
    expect(c.models.map((m) => [m.slug, m.default_reasoning_level, m.priority])).toEqual([
      ['gemini-4-neon-high', 'high', 0],
      ['gemini-4-hydrogen-medium', 'medium', 1],
      ['gemini-4-carbon-medium', 'medium', 2],
      ['claude-opus-5-5-medium', 'medium', 3],
      ['claude-sonnet-5-5-medium', 'medium', 4],
    ]);
    const neon = c.models[0]!;
    expect(neon.supported_reasoning_levels.map((l) => l.effort)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(c.models[2]!.supported_reasoning_levels.map((l) => l.effort)).toEqual(['low', 'medium', 'high']);
    // what Codex 0.178 needs to load the entry, and the fallback metadata the relay was tested with
    expect(neon).toMatchObject({
      display_name: 'Gemini 4 Neon',
      visibility: 'list',
      shell_type: 'shell_command',
      base_instructions: CODEX_BASE_INSTRUCTIONS,
      context_window: 64000,
      auto_compact_token_limit: 50000,
      input_modalities: ['text', 'image'],
      truncation_policy: { mode: 'bytes', limit: 10000 },
      // Computer Use / Browser Use on, Code Mode off (the relay cannot run its freeform exec tool)
      node_repl_disabled: false,
      node_repl_auto_review_required: false,
      supports_image_detail_original: false,
    });
    expect(neon).not.toHaveProperty('tool_mode');
    expect(CODEX_BASE_INSTRUCTIONS).toMatch(/^You are a coding agent running in the Codex CLI/);
  });

  it('keeps a configured alias that is no agy id as an entry without levels', () => {
    const c = buildModelCatalog(['x-low', 'x-high'], 'agy-gemini');
    expect(c.models.map((m) => [m.slug, m.default_reasoning_level])).toEqual([
      ['agy-gemini', undefined],
      ['x-low', 'low'],
    ]);
    expect(c.models[0]!.supported_reasoning_levels).toEqual([]);
  });
});
