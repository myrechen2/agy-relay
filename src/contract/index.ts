/**
 * M4 contract: parse agy results into ModelDecision, validate tool arguments with ajv, classify failures, build repair notes.
 *
 * Task: T5 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §6.2.
 * Depends only on src/types.
 *
 * Typical use in relay-core:
 *   const parser = createContractParser({ allowParallel: req.allowParallel });
 *   let r = parser.parse(result, req.tools);
 *   if (!r.ok && r.kind === 'invalid_output' && retries left) -> re-render prompt with parser.repairNote(r.error)
 *   if (!r.ok && r.kind === 'agy_error_fatal') -> throw new RelayError(classifyAgyFailure(result)!.code, r.error)
 *   if still failing -> degradedDecision(result)
 */
export { classifyAgyFailure, parseAgyErrorLine } from './classify.js';
export type { AgyFailure, AgyErrorLine } from './classify.js';
export { extractJsonObject } from './extract.js';
export type { Extracted, ExtractSource } from './extract.js';
export { createContractParser, degradedDecision, parseContract, repairNote } from './parser.js';
export type { ContractParserOptions } from './parser.js';
export { validateArguments } from './validate.js';
