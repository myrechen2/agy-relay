/**
 * Responses API request -> CanonicalRequest (docs/02 §2.2, §4).
 *
 * Pure: no I/O and no logging. Anything the codec drops or rewrites is reported in `warnings` so the caller
 * (relay-core) can log it. Malformed requests throw `RelayError('bad_request')`.
 */
import { randomUUID } from 'node:crypto';
import { RelayError } from '../types/index.js';
import type {
  CanonicalItem,
  CanonicalRequest,
  ContentPart,
  Effort,
  JSONSchema,
  ToolSpec,
} from '../types/index.js';

export interface DecodeOptions {
  /** HTTP request headers. Keys are matched case-insensitively. Used for `session-id` and turn metadata. */
  headers?: Record<string, string | string[] | undefined>;
  /**
   * Tool allowlist (config `tools.allow`). Namespace functions are named "ns.fn". When omitted every
   * function tool is kept. Server-side tools such as `web_search` are always dropped: the relay cannot run them.
   */
  toolAllow?: readonly string[];
  /** Session key when neither `prompt_cache_key` nor `session-id` is present. Default: a random UUID. */
  fallbackSessionKey?: () => string;
}

export interface CodecWarning {
  code:
    | 'ignored_item'
    | 'ignored_content'
    | 'ignored_tool'
    | 'unsupported_image'
    | 'unknown_effort'
    | 'bad_tool_arguments';
  message: string;
}

export interface DecodeResult {
  request: CanonicalRequest;
  warnings: CodecWarning[];
}

/** Item types Codex sends that carry nothing the relay needs (we never emit reasoning). Dropped silently. */
const SILENT_ITEM_TYPES = new Set(['reasoning']);

const EFFORTS: readonly Effort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
/** OpenAI effort names agy does not have. */
const EFFORT_ALIASES: Record<string, Effort> = { minimal: 'low' };

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

function header(headers: DecodeOptions['headers'], name: string): string | undefined {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== want) continue;
    const first = Array.isArray(v) ? v[0] : v;
    return nonEmpty(first);
  }
  return undefined;
}

function badRequest(message: string): never {
  throw new RelayError('bad_request', message);
}

/** Decode a Codex `POST /v1/responses` body. `body` is the parsed JSON, untrusted. */
export function decodeResponsesRequest(body: unknown, opts: DecodeOptions = {}): DecodeResult {
  if (!isObj(body)) badRequest('request body must be a JSON object');
  const warnings: CodecWarning[] = [];

  const model = nonEmpty(body.model);
  if (!model) badRequest('`model` is required');
  if (body.stream !== true) badRequest('only streaming requests are supported: set `stream: true`');

  const systemTexts: string[] = [];
  const instructions = nonEmpty(body.instructions);
  if (instructions) systemTexts.push(instructions);

  const turns: CanonicalItem[] = [];
  const input = body.input;
  if (typeof input === 'string') {
    if (input !== '') turns.push({ kind: 'user', parts: [{ type: 'text', text: input }] });
  } else if (Array.isArray(input)) {
    input.forEach((item, index) => decodeItem(item, index, systemTexts, turns, warnings));
  } else {
    badRequest('`input` must be a string or an array');
  }

  const request: CanonicalRequest = {
    sessionKey:
      nonEmpty(body.prompt_cache_key) ??
      header(opts.headers, 'session-id') ??
      (opts.fallbackSessionKey ?? randomUUID)(),
    model,
    systemTexts,
    turns,
    tools: decodeTools(body.tools, opts.toolAllow, warnings),
    // OpenAI's default is true; Codex always sends it explicitly.
    allowParallel: body.parallel_tool_calls !== false,
  };

  const turnId = decodeTurnId(body, opts.headers);
  if (turnId) request.turnId = turnId;

  const effort = decodeEffort(body.reasoning, warnings);
  if (effort) request.effort = effort;

  return { request, warnings };
}

function decodeItem(
  item: unknown,
  index: number,
  systemTexts: string[],
  turns: CanonicalItem[],
  warnings: CodecWarning[],
): void {
  if (!isObj(item)) badRequest(`input[${index}] must be an object`);
  // "Easy" input messages may omit `type`.
  const type = str(item.type) ?? (typeof item.role === 'string' ? 'message' : undefined);
  const where = `input[${index}]`;

  switch (type) {
    case 'message': {
      const role = str(item.role);
      if (role === 'developer' || role === 'system') {
        const text = textOf(item.content, where, warnings);
        if (text) systemTexts.push(text);
      } else if (role === 'user') {
        const parts = partsOf(item.content, where, warnings);
        if (parts.length > 0) turns.push({ kind: 'user', parts });
      } else if (role === 'assistant') {
        const text = textOf(item.content, where, warnings);
        if (text) turns.push({ kind: 'assistant', text });
      } else {
        warnings.push({
          code: 'ignored_item',
          message: `${where}: message with unknown role ${String(role)}`,
        });
      }
      return;
    }
    case 'function_call': {
      const callId = nonEmpty(item.call_id);
      const name = nonEmpty(item.name);
      if (!callId || !name) badRequest(`${where}: function_call needs call_id and name`);
      const ns = nonEmpty(item.namespace);
      turns.push({
        kind: 'tool_call',
        callId,
        name: ns ? `${ns}.${name}` : name,
        argumentsJson: normalizeArguments(item.arguments, where, warnings),
      });
      return;
    }
    case 'function_call_output': {
      const callId = nonEmpty(item.call_id);
      if (!callId) badRequest(`${where}: function_call_output needs call_id`);
      turns.push({ kind: 'tool_result', callId, parts: partsOf(item.output, where, warnings) });
      return;
    }
    default:
      if (type && SILENT_ITEM_TYPES.has(type)) return;
      warnings.push({ code: 'ignored_item', message: `${where}: unsupported item type ${String(type)}` });
  }
}

/** Keep the JSON string as-is when it parses; otherwise pass it through and warn (the model sees what Codex saw). */
function normalizeArguments(v: unknown, where: string, warnings: CodecWarning[]): string {
  if (typeof v !== 'string') {
    if (v === undefined || v === null) return '{}';
    return JSON.stringify(v);
  }
  if (v.trim() === '') return '{}';
  try {
    JSON.parse(v);
  } catch {
    warnings.push({
      code: 'bad_tool_arguments',
      message: `${where}: function_call.arguments is not valid JSON`,
    });
  }
  return v;
}

/** Content as a list of parts: a string becomes one text part. */
function partsOf(content: unknown, where: string, warnings: CodecWarning[]): ContentPart[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
  if (content === undefined || content === null) return [];
  if (!Array.isArray(content)) badRequest(`${where}: content must be a string or an array`);

  const parts: ContentPart[] = [];
  content.forEach((p, i) => {
    const at = `${where}.content[${i}]`;
    if (!isObj(p)) {
      warnings.push({ code: 'ignored_content', message: `${at}: not an object` });
      return;
    }
    switch (p.type) {
      case 'input_text':
      case 'output_text':
      case 'text': {
        const text = str(p.text);
        if (text !== undefined && text !== '') parts.push({ type: 'text', text });
        return;
      }
      case 'input_image': {
        parts.push(decodeImage(p, at, warnings));
        return;
      }
      default:
        warnings.push({
          code: 'ignored_content',
          message: `${at}: unsupported content type ${String(p.type)}`,
        });
    }
  });
  return parts;
}

/** Text-only view of content (system and assistant messages). Images there are dropped with a warning. */
function textOf(content: unknown, where: string, warnings: CodecWarning[]): string {
  const texts: string[] = [];
  for (const part of partsOf(content, where, warnings)) {
    if (part.type === 'text') texts.push(part.text);
    else warnings.push({ code: 'ignored_content', message: `${where}: image in a non-user message dropped` });
  }
  return texts.join('\n\n');
}

const DATA_URL = /^data:([^;,]+)((?:;[^;,]*)*);base64,(.*)$/s;

function decodeImage(p: Obj, at: string, warnings: CodecWarning[]): ContentPart {
  const url = str(p.image_url) ?? (isObj(p.image_url) ? str(p.image_url.url) : undefined);
  const m = url ? DATA_URL.exec(url) : null;
  if (!m || !m[1] || m[3] === undefined) {
    // Remote URLs and file ids would need a fetch; the relay is offline by design.
    warnings.push({ code: 'unsupported_image', message: `${at}: only base64 data URL images are supported` });
    return { type: 'text', text: '[image omitted: unsupported image source]' };
  }
  const part: ContentPart = { type: 'image', mime: m[1].toLowerCase(), dataBase64: m[3].replace(/\s+/g, '') };
  const detail = nonEmpty(p.detail);
  if (detail) part.detail = detail;
  return part;
}

function decodeTools(
  tools: unknown,
  allow: readonly string[] | undefined,
  warnings: CodecWarning[],
): ToolSpec[] {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools)) badRequest('`tools` must be an array');

  const all: ToolSpec[] = [];
  tools.forEach((t, i) => {
    if (!isObj(t)) return;
    if (t.type === 'function') {
      const spec = functionSpec(t, undefined);
      if (spec) all.push(spec);
    } else if (t.type === 'namespace' && Array.isArray(t.tools)) {
      const ns = nonEmpty(t.name);
      for (const inner of t.tools) {
        if (isObj(inner) && inner.type === 'function') {
          const spec = functionSpec(inner, ns);
          if (spec) all.push(spec);
        }
      }
    } else {
      warnings.push({
        code: 'ignored_tool',
        message: `tools[${i}]: ${String(t.type)} is a server-side tool the relay cannot run`,
      });
    }
  });

  if (!allow) return all;
  const allowed = new Set(allow);
  return all.filter((s) => allowed.has(s.name));
}

function functionSpec(t: Obj, ns: string | undefined): ToolSpec | undefined {
  const name = nonEmpty(t.name);
  if (!name) return undefined;
  return {
    name: ns ? `${ns}.${name}` : name,
    description: str(t.description) ?? '',
    parameters: isObj(t.parameters) ? (t.parameters as JSONSchema) : { type: 'object', properties: {} },
  };
}

function decodeTurnId(body: Obj, headers: DecodeOptions['headers']): string | undefined {
  if (isObj(body.client_metadata)) {
    const id = nonEmpty(body.client_metadata.turn_id);
    if (id) return id;
  }
  const meta = header(headers, 'x-codex-turn-metadata');
  if (!meta) return undefined;
  try {
    const parsed: unknown = JSON.parse(meta);
    return isObj(parsed) ? nonEmpty(parsed.turn_id) : undefined;
  } catch {
    return undefined;
  }
}

function decodeEffort(reasoning: unknown, warnings: CodecWarning[]): Effort | undefined {
  if (!isObj(reasoning)) return undefined;
  const raw = nonEmpty(reasoning.effort)?.toLowerCase();
  if (!raw) return undefined;
  if ((EFFORTS as readonly string[]).includes(raw)) return raw as Effort;
  const alias = EFFORT_ALIASES[raw];
  if (alias) return alias;
  warnings.push({
    code: 'unknown_effort',
    message: `reasoning.effort ${raw} is not supported; using the default`,
  });
  return undefined;
}
