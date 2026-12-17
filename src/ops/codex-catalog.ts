/**
 * The Codex model catalog `codex-use` writes (config.toml `model_catalog_json`), so Codex lists the agy
 * models with the thinking levels each one has, instead of its own GPT list.
 *
 * agy model ids carry the level as a suffix (gemini-4-hydrogen-low ... -xhigh). The catalog has one entry
 * per family; its slug is a full agy id (the default level), and the levels become Codex's reasoning
 * efforts. The relay turns the effort Codex sends back into the suffix (core resolveModel), so picking
 * "low" for gemini-4-hydrogen-medium runs gemini-4-hydrogen-low.
 *
 * Every other field copies Codex 0.178's fallback metadata for unknown models (models-manager
 * model_info_from_slug), which is what the relay was tested with, plus the relay's context window, and these
 * capabilities, spelled out like DeepSeek's Codex catalog does:
 *
 * - Image input (`input_modalities` with "image"): Codex keeps screenshots and pasted images in the request
 *   and offers `view_image`; the relay saves them as files agy opens (media module).
 * - Computer Use and Browser Use (`node_repl_disabled: false`): Codex's bundled plugins run through the
 *   `node_repl` MCP server, which reads this flag from the turn metadata. The relay lets the model see and call
 *   its tools (`mcp__node_repl.*` in the tool allowlist).
 * - No Code Mode (`tool_mode` left out): with it Codex sends one freeform `exec` tool the relay cannot run.
 * - `supports_image_detail_original: false`: Codex sends screenshots resized, which keeps agy turns smaller.
 */
import { CODEX_BASE_INSTRUCTIONS } from './codex-base-instructions.js';
import { CODEX_AUTO_COMPACT_TOKEN_LIMIT, CODEX_CONTEXT_WINDOW } from './snippet.js';

export const AGY_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const;
export type AgyLevel = (typeof AGY_LEVELS)[number];
const SUFFIX = /^(.+)-(low|medium|high|xhigh)$/;

/** `agy models` of agy 1.5.32 (ACP session/new, test/fixtures/agy/1.5.32/acp-hello.log.json), orchestrators left out. */
export const KNOWN_AGY_MODELS: readonly string[] = [
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
];

const LEVEL_TEXT: Record<AgyLevel, string> = {
  low: 'Fastest, lightest thinking',
  medium: 'Balanced speed and thinking',
  high: 'Deeper thinking for complex problems',
  xhigh: 'Deepest thinking, slowest',
};

export interface AgyFamily {
  family: string;
  levels: AgyLevel[];
}

/** Groups agy model ids by family, in first-seen order. Ids without a level suffix are left out. */
export function groupAgyModels(ids: readonly string[]): AgyFamily[] {
  const map = new Map<string, Set<AgyLevel>>();
  for (const id of ids) {
    const m = SUFFIX.exec(id);
    if (!m) continue;
    const set = map.get(m[1]!) ?? new Set<AgyLevel>();
    set.add(m[2] as AgyLevel);
    map.set(m[1]!, set);
  }
  return [...map].map(([family, set]) => ({ family, levels: AGY_LEVELS.filter((l) => set.has(l)) }));
}

/** gemini-4-hydrogen -> "Gemini 4 Hydrogen"; claude-opus-5-5 -> "Claude Opus 5.5". */
export function displayName(family: string): string {
  return family
    .replace(/(\d)-(?=\d)/g, '$1.')
    .split('-')
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(' ');
}

function entry(
  slug: string,
  name: string,
  description: string,
  levels: AgyLevel[],
  level: AgyLevel | undefined,
  priority: number,
) {
  return {
    slug,
    display_name: name,
    description,
    ...(level ? { default_reasoning_level: level } : {}),
    supported_reasoning_levels: levels.map((effort) => ({ effort, description: LEVEL_TEXT[effort] })),
    shell_type: 'shell_command',
    visibility: 'list',
    supported_in_api: true,
    priority,
    availability_nux: null,
    upgrade: null,
    base_instructions: CODEX_BASE_INSTRUCTIONS,
    include_skills_usage_instructions: false,
    include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false,
    default_reasoning_summary: 'auto',
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: null,
    web_search_tool_type: 'text',
    truncation_policy: { mode: 'bytes', limit: 10_000 },
    supports_image_detail_original: false,
    context_window: CODEX_CONTEXT_WINDOW,
    max_context_window: CODEX_CONTEXT_WINDOW,
    auto_compact_token_limit: CODEX_AUTO_COMPACT_TOKEN_LIMIT,
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ['text', 'image'],
    supports_search_tool: false,
    node_repl_disabled: false,
    node_repl_auto_review_required: false,
  };
}

export interface ModelCatalog {
  models: ReturnType<typeof entry>[];
}

/**
 * One catalog entry per agy family, `defaultModel` (config.toml `model`) first. A family's slug is
 * `defaultModel` when that is one of its ids, else its -medium id (or its lowest level). A `defaultModel`
 * that is no agy id (a config.models alias) gets an entry of its own without levels.
 */
export function buildModelCatalog(agyModelIds: readonly string[], defaultModel: string): ModelCatalog {
  const families = groupAgyModels(agyModelIds);
  const own = SUFFIX.exec(defaultModel);
  const ownFamily = own && families.find((f) => f.family === own[1] && f.levels.includes(own[2] as AgyLevel));
  const models: ModelCatalog['models'] = [];
  if (!ownFamily) {
    models.push(
      entry(defaultModel, defaultModel, 'Model name mapped by agy-relay.config.json', [], undefined, 0),
    );
  }
  const ordered = ownFamily ? [ownFamily, ...families.filter((f) => f !== ownFamily)] : families;
  for (const f of ordered) {
    const mine = f === ownFamily;
    const level: AgyLevel = mine
      ? (own![2] as AgyLevel)
      : f.levels.includes('medium')
        ? 'medium'
        : f.levels[0]!;
    const slug = mine ? defaultModel : `${f.family}-${level}`;
    models.push(
      entry(slug, displayName(f.family), `${f.family} through agy-relay`, f.levels, level, models.length),
    );
  }
  return { models };
}
