/**
 * Maps agy `--output-format stream-json` lines to AgyEvent (docs/05 §2, official headless docs).
 * Payloads are nested under a key named after the event ({"event":"init","init":{...}}); flat payloads are
 * accepted too in case a version differs. Anything unrecognised becomes { type: 'unknown' } rather than an error.
 */
import type { AgyEvent, AgyResult, AgyToolInfo, AgyUsage } from '../types/index.js';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Returns null for blank lines. */
export function parseAgyLine(line: string): AgyEvent | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { type: 'unknown', raw: line };
  }
  if (!isObj(parsed)) return { type: 'unknown', raw: parsed };
  switch (parsed.event) {
    case 'init':
      return toInit(parsed);
    case 'step_update':
      return toStep(parsed);
    case 'result': {
      const payload = isObj(parsed.result) ? parsed.result : parsed;
      return { type: 'result', result: toAgyResult(payload, str(parsed.conversation_id)) };
    }
    default:
      return { type: 'unknown', raw: parsed };
  }
}

function toInit(e: Obj): AgyEvent {
  const p = isObj(e.init) ? e.init : e;
  const tools = Array.isArray(p.tools)
    ? p.tools
        .map((t) => (typeof t === 'string' ? t : isObj(t) ? (str(t.name) ?? str(t.id)) : undefined))
        .filter((t): t is string => t !== undefined)
    : [];
  const ev: AgyEvent = {
    type: 'init',
    tools,
    permissionMode: str(p.permission_mode) ?? '',
    raw: e,
  };
  const conversationId = str(e.conversation_id) ?? str(p.conversation_id);
  if (conversationId !== undefined) ev.conversationId = conversationId;
  const model = str(p.model);
  if (model !== undefined) ev.model = model;
  return ev;
}

function toStep(e: Obj): AgyEvent {
  const s = isObj(e.step_update) ? e.step_update : e;
  const toolInfo = isObj(s.tool_info) ? toToolInfo(s.tool_info) : undefined;
  const ev: AgyEvent = {
    type: 'step',
    stepIndex: num(s.step_index) ?? -1,
    state: str(s.state) ?? 'UNKNOWN',
    stepType: str(s.step_type) ?? 'unknown',
    raw: e,
  };
  const toolName = str(s.tool_name) ?? toolInfo?.name;
  if (toolName !== undefined) ev.toolName = toolName;
  const textDelta = str(s.text_delta);
  if (textDelta !== undefined) ev.textDelta = textDelta;
  if (toolInfo) ev.toolInfo = toolInfo;
  return ev;
}

function toToolInfo(t: Obj): AgyToolInfo {
  const info: AgyToolInfo = {};
  const name = str(t.name);
  if (name !== undefined) info.name = name;
  if ('parameters' in t) info.parameters = t.parameters;
  if ('output' in t) info.output = t.output;
  if (isObj(t.error)) {
    const err: NonNullable<AgyToolInfo['error']> = {};
    const type = str(t.error.type);
    const message = str(t.error.message);
    if (type !== undefined) err.type = type;
    if (message !== undefined) err.message = message;
    info.error = err;
  } else if (typeof t.error === 'string') {
    info.error = { message: t.error };
  }
  return info;
}

/** Converts a `result` payload (same shape as the `--output-format json` envelope). exitCode is filled later. */
export function toAgyResult(r: Obj, fallbackConversationId?: string): AgyResult {
  const result: AgyResult = {
    conversationId: str(r.conversation_id) ?? fallbackConversationId ?? '',
    status: str(r.status) ?? 'INVALID',
    response:
      typeof r.response === 'string' ? r.response : r.response == null ? '' : JSON.stringify(r.response),
    exitCode: null,
  };
  if (r.structured_output !== undefined) result.structuredOutput = r.structured_output;
  if (typeof r.error === 'string') result.error = r.error;
  else if (isObj(r.error)) result.error = str(r.error.message) ?? JSON.stringify(r.error);
  if (Array.isArray(r.denied_actions)) {
    result.deniedActions = r.denied_actions.map((d) => {
      if (typeof d === 'string') return { action: d };
      if (!isObj(d)) return { action: JSON.stringify(d) };
      const out: { action: string; display_name?: string } = { action: str(d.action) ?? JSON.stringify(d) };
      const dn = str(d.display_name);
      if (dn !== undefined) out.display_name = dn;
      return out;
    });
  }
  const usage = toUsage(r.usage);
  if (usage) result.usage = usage;
  const duration = num(r.duration_seconds);
  if (duration !== undefined) result.durationSeconds = duration;
  return result;
}

function toUsage(u: unknown): AgyUsage | undefined {
  if (!isObj(u)) return undefined;
  const input = num(u.input_tokens) ?? 0;
  const output = num(u.output_tokens) ?? 0;
  const usage: AgyUsage = {
    input_tokens: input,
    output_tokens: output,
    total_tokens: num(u.total_tokens) ?? input + output + (num(u.thinking_tokens) ?? 0),
  };
  const thinking = num(u.thinking_tokens);
  if (thinking !== undefined) usage.thinking_tokens = thinking;
  const cacheRead = num(u.cache_read_tokens);
  if (cacheRead !== undefined) usage.cache_read_tokens = cacheRead;
  return usage;
}
