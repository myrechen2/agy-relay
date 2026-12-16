/** Validates tool arguments against each tool's own parameter schema with ajv (docs/02 §6.2 step 3). */
import { Ajv } from 'ajv';
import type { ErrorObject, ValidateFunction } from 'ajv';
import type { JSONSchema } from '../types/index.js';

// strict:false because Codex schemas are written for OpenAI, not for ajv's strict mode.
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });

/** Compiled validators by schema text. null = schema did not compile; such tools are not validated. */
const cache = new Map<string, ValidateFunction | null>();
const CACHE_LIMIT = 256;

function validatorFor(schema: JSONSchema): ValidateFunction | null {
  const key = JSON.stringify(schema);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let fn: ValidateFunction | null;
  try {
    // A $schema we do not know (e.g. 2020-12) makes ajv throw; the keywords Codex uses are the same.
    const { $schema: _ignored, ...rest } = schema;
    fn = ajv.compile(rest);
  } catch {
    fn = null;
  }
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, fn);
  return fn;
}

function fieldPath(instancePath: string): string {
  return instancePath.replace(/^\//, '').replace(/\//g, '.');
}

function describe(e: ErrorObject): string {
  const at = fieldPath(e.instancePath);
  const where = at ? ` in \`${at}\`` : '';
  const p = e.params as Record<string, unknown>;
  switch (e.keyword) {
    case 'required':
      return `missing required field \`${at ? `${at}.` : ''}${String(p.missingProperty)}\``;
    case 'additionalProperties':
      return `unknown field \`${String(p.additionalProperty)}\`${where}`;
    case 'type':
      return `\`${at || '(arguments)'}\` must be ${String(p.type)}`;
    case 'enum':
      return `\`${at || '(arguments)'}\` must be one of ${JSON.stringify(p.allowedValues)}`;
    default:
      return `\`${at || '(arguments)'}\` ${e.message ?? 'is invalid'}`;
  }
}

/** Returns human-readable problems (at most `limit`), empty when valid or when the schema is unusable. */
export function validateArguments(schema: JSONSchema, args: unknown, limit = 3): string[] {
  const fn = validatorFor(schema);
  if (!fn || fn(args)) return [];
  const seen = new Set<string>();
  for (const e of fn.errors ?? []) {
    seen.add(describe(e));
    if (seen.size >= limit) break;
  }
  return [...seen];
}
