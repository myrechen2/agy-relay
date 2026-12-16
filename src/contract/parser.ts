/** agy result -> ModelDecision (docs/02 §6.2): pick the JSON, normalise it, validate every call. */
import type {
  AgyResult,
  ContractParser,
  ContractParseResult,
  DecisionToolCall,
  ModelDecision,
  ToolSpec,
} from '../types/index.js';
import { classifyAgyFailure } from './classify.js';
import { extractJsonObject } from './extract.js';
import { validateArguments } from './validate.js';

export interface ContractParserOptions {
  /** false = more than one tool call is an error. Mirrors CanonicalRequest.allowParallel. Default true. */
  allowParallel?: boolean;
}

const MAX_ERROR = 1500;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The contract object: structured_output first, then JSON found in the response text. */
function pickOutput(result: AgyResult): Record<string, unknown> | undefined {
  const so = result.structuredOutput;
  if (isPlainObject(so)) return so;
  if (typeof so === 'string') {
    const fromString = extractJsonObject(so);
    if (fromString) return fromString.value;
  }
  return extractJsonObject(result.response ?? '')?.value;
}

/**
 * Arguments as an object. Accepts what the schema asks for (a JSON string) and the usual
 * near-misses: an object instead of a string, an `arguments` key, an empty string for "{}",
 * and a double-encoded string.
 */
function readArguments(
  call: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const raw = call.arguments_json !== undefined ? call.arguments_json : call.arguments;
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (isPlainObject(raw)) return { ok: true, value: raw };
  if (typeof raw !== 'string') return { ok: false, error: 'arguments_json must be a string' };
  if (raw.trim() === '') return { ok: true, value: {} };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `arguments_json is not valid JSON (${(e as Error).message})` };
  }
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      /* fall through to the object check */
    }
  }
  if (!isPlainObject(value)) return { ok: false, error: 'arguments_json must encode a JSON object' };
  return { ok: true, value };
}

function fail(errors: string[]): ContractParseResult {
  let error = errors.join('; ');
  if (error.length > MAX_ERROR) error = `${error.slice(0, MAX_ERROR)}…`;
  return { ok: false, kind: 'invalid_output', error };
}

export function parseContract(
  result: AgyResult,
  tools: readonly ToolSpec[],
  opts: ContractParserOptions = {},
): ContractParseResult {
  const failure = classifyAgyFailure(result);
  if (failure) return { ok: false, kind: failure.kind, error: failure.message };

  const out = pickOutput(result);
  if (!out) {
    return fail(['your reply was not a JSON object with "message" and "tool_calls"']);
  }
  if (!('message' in out) && !('tool_calls' in out)) {
    return fail(['the JSON object must have the keys "message" and "tool_calls"']);
  }

  const errors: string[] = [];
  let message = '';
  if (typeof out.message === 'string') message = out.message.trim();
  else if (out.message !== undefined && out.message !== null) errors.push('"message" must be a string');

  let rawCalls: unknown[] = [];
  if (Array.isArray(out.tool_calls)) rawCalls = out.tool_calls;
  else if (out.tool_calls !== undefined && out.tool_calls !== null)
    errors.push('"tool_calls" must be an array');

  const byName = new Map(tools.map((t) => [t.name, t]));
  const available = tools.length > 0 ? tools.map((t) => t.name).join(', ') : 'none';
  const toolCalls: DecisionToolCall[] = [];

  rawCalls.forEach((rc, i) => {
    const at = `tool_calls[${i}]`;
    if (!isPlainObject(rc)) {
      errors.push(`${at} must be an object with "name" and "arguments_json"`);
      return;
    }
    const name = typeof rc.name === 'string' ? rc.name.trim() : '';
    if (!name) {
      errors.push(`${at} is missing "name"`);
      return;
    }
    const tool = byName.get(name);
    if (!tool) {
      errors.push(`${at}: \`${name}\` is not an available tool (available: ${available})`);
      return;
    }
    const args = readArguments(rc);
    if (!args.ok) {
      errors.push(`${at} \`${name}\`: ${args.error}`);
      return;
    }
    const problems = validateArguments(tool.parameters, args.value);
    if (problems.length > 0) {
      errors.push(`${at} \`${name}\`: ${problems.join(', ')}`);
      return;
    }
    toolCalls.push({ name, argumentsJson: JSON.stringify(args.value) });
  });

  if (opts.allowParallel === false && rawCalls.length > 1) {
    errors.push(`only one tool call per turn is allowed, got ${rawCalls.length}`);
  }
  if (errors.length === 0 && message === '' && rawCalls.length === 0) {
    errors.push('both "message" and "tool_calls" are empty; answer the user or call a tool');
  }
  if (errors.length > 0) return fail(errors);

  const decision: ModelDecision = { message, toolCalls, raw: result.response ?? '', degraded: false };
  return { ok: true, decision };
}

/** Correction appended to the prompt on retry (the prompt module wraps it in <repair_note>). */
export function repairNote(error: string): string {
  return [
    `Your previous reply could not be used: ${error}`,
    'Reply again with one JSON object that has exactly the keys "message" (a string) and "tool_calls" (an array).',
    'Each tool call needs "name", one of the available tools, and "arguments_json", a string containing a JSON object that matches that tool\'s parameters.',
    'Do not use any tools of your own.',
  ].join('\n');
}

/**
 * Fallback after the retries are spent (docs/02 §6.2 step 5): plain text so the Codex session
 * goes on. Uses the JSON's own "message" when there is one, so the user does not see raw JSON.
 */
export function degradedDecision(result: AgyResult): ModelDecision {
  const raw = result.response ?? '';
  const out = pickOutput(result);
  let message = out && typeof out.message === 'string' ? out.message.trim() : '';
  if (!message && !out) message = raw.trim();
  if (!message) {
    message = result.error
      ? `The model returned no usable answer (${result.error.trim()}). Please rephrase or try again.`
      : 'The model returned no usable answer. Please rephrase or try again.';
  }
  return { message, toolCalls: [], raw, degraded: true };
}

export function createContractParser(opts: ContractParserOptions = {}): ContractParser {
  return {
    parse: (result, tools) => parseContract(result, tools, opts),
    repairNote,
  };
}
