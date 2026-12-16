/**
 * The JSON Schema passed to agy with --json-schema (docs/02 §6.2). Its shape is ContractOutput.
 * Tool arguments stay a JSON string: merging every tool's parameter schema into one big oneOf is
 * unreliable with Gemini structured output, so the contract module validates arguments with ajv.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { JSONSchema, ToolSpec } from '../types/index.js';

export interface ContractSchemaOptions {
  /** false limits tool_calls to one item. Mirrors CanonicalRequest.allowParallel. */
  allowParallel: boolean;
}

export function buildContractSchema(tools: readonly ToolSpec[], opts: ContractSchemaOptions): JSONSchema {
  const names = [...new Set(tools.map((t) => t.name))];
  const nameSchema: JSONSchema =
    names.length > 0
      ? { type: 'string', enum: names, description: 'Name of one of the available tools.' }
      : { type: 'string', description: 'Name of one of the available tools.' };

  const toolCalls: JSONSchema = {
    type: 'array',
    description:
      'Tools for the calling program to run for you, in order. Empty when you are answering the user.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'arguments_json'],
      properties: {
        name: nameSchema,
        arguments_json: {
          type: 'string',
          description:
            "The tool's arguments as a JSON object encoded in a string, matching that tool's parameter schema.",
        },
      },
    },
  };
  if (names.length === 0) toolCalls.maxItems = 0;
  else if (!opts.allowParallel) toolCalls.maxItems = 1;

  return {
    type: 'object',
    additionalProperties: false,
    required: ['message', 'tool_calls'],
    properties: {
      message: {
        type: 'string',
        description: 'Text for the user. When calling tools, a short note on what you are doing, or empty.',
      },
      tool_calls: toolCalls,
    },
  };
}

/** Stable short hash of a schema; the schema is built deterministically, so JSON.stringify is canonical. */
export function contractSchemaHash(schema: JSONSchema): string {
  return createHash('sha256').update(JSON.stringify(schema)).digest('hex').slice(0, 16);
}

export interface WrittenSchema {
  path: string;
  hash: string;
  /** false when a file with the same content hash already existed. */
  written: boolean;
}

/**
 * Writes the schema to `<dir>/contract-<hash>.schema.json` unless that file already exists, and
 * returns its path for --json-schema. The write goes through a temp file and a rename so a
 * concurrent reader never sees half a file.
 */
export async function writeContractSchema(dir: string, schema: JSONSchema): Promise<WrittenSchema> {
  const hash = contractSchemaHash(schema);
  const file = path.join(dir, `contract-${hash}.schema.json`);
  if (existsSync(file)) return { path: file, hash, written: false };
  await mkdir(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(schema, null, 2), 'utf8');
  try {
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    // Windows refuses to rename over a file another writer just created; same content, so keep theirs.
    if (existsSync(file)) return { path: file, hash, written: false };
    throw err;
  }
  return { path: file, hash, written: true };
}
