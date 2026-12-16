/**
 * Lenient JSON extraction from agy's free-text `response`, used when `structured_output` is
 * missing (docs/02 §6.2 step 2): whole text, then ```json fences, then balanced {...} spans.
 */

export type ExtractSource = 'whole' | 'fence' | 'scan';

export interface Extracted {
  value: Record<string, unknown>;
  source: ExtractSource;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return isPlainObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function looksLikeContract(v: Record<string, unknown>): boolean {
  return 'tool_calls' in v || 'message' in v;
}

/** Balanced top-level {...} spans, skipping braces inside JSON strings. */
function* objectSpans(text: string): Generator<string> {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) yield text.slice(start, i + 1);
    }
  }
}

/** First JSON object in `text`, preferring one with `message` or `tool_calls` keys. */
export function extractJsonObject(text: string): Extracted | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;

  const whole = tryParseObject(trimmed);
  if (whole) return { value: whole, source: 'whole' };

  let fallback: Extracted | undefined;
  const fence = /```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/g;
  for (const m of trimmed.matchAll(fence)) {
    const v = tryParseObject(m[1]!.trim());
    if (!v) continue;
    if (looksLikeContract(v)) return { value: v, source: 'fence' };
    fallback ??= { value: v, source: 'fence' };
  }

  for (const span of objectSpans(trimmed)) {
    const v = tryParseObject(span);
    if (!v) continue;
    if (looksLikeContract(v)) return { value: v, source: 'scan' };
    fallback ??= { value: v, source: 'scan' };
  }
  return fallback;
}
