/**
 * M3 prompt: CanonicalRequest -> agy prompt text; tool allowlist; contract JSON Schema file generation.
 *
 * Task: T4 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §6.1–§6.3.
 * Depends only on src/types.
 *
 * Typical use in relay-core:
 *   const tools = applyToolAllowlist(canonical.tools, config.tools.allow);
 *   const req = { ...canonical, tools };
 *   const prompt = renderPrompt(req, { toolResultMaxBytes: config.contract.toolResultMaxBytes, repairNote });
 *   const schema = await writeContractSchema(isolation.cwd, buildContractSchema(tools, { allowParallel: req.allowParallel }));
 *   backend.run({ prompt: prompt.text, jsonSchemaPath: schema.path, ... })
 */
export { applyToolAllowlist } from './tools.js';
export { buildContractSchema, contractSchemaHash, writeContractSchema } from './schema.js';
export type { ContractSchemaOptions, WrittenSchema } from './schema.js';
export {
  DEFAULT_MAX_PROMPT_BYTES,
  DEFAULT_TOOL_RESULT_MAX_BYTES,
  SHRUNK_TOOL_RESULT_BYTES,
  defaultImagePlaceholder,
  escapeEmbedded,
  renderPrompt,
} from './render.js';
export type { ImagePart, RenderedPrompt, RenderOptions } from './render.js';
export { truncateMiddle, utf8Bytes } from './truncate.js';
