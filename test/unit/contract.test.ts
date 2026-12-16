import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifyAgyFailure,
  parseAgyErrorLine,
  createContractParser,
  degradedDecision,
  extractJsonObject,
  parseContract,
  repairNote,
  validateArguments,
} from '../../src/contract/index.js';
import { applyToolAllowlist, buildContractSchema } from '../../src/prompt/index.js';
import { DEFAULT_TOOL_ALLOWLIST } from '../../src/types/index.js';
import type { AgyResult, ToolSpec } from '../../src/types/index.js';
import { loadCodexFixture } from '../kit/fixtures.js';
import { canonicalFromFixture } from './helpers/canonical-from-fixture.js';

// The real Codex tool schemas, as recorded.
const codexTools: ToolSpec[] = applyToolAllowlist(
  canonicalFromFixture(loadCodexFixture('01-first-turn-request.json').body).tools,
  DEFAULT_TOOL_ALLOWLIST,
);

function ok(fields: Partial<AgyResult> = {}): AgyResult {
  return { conversationId: 'conv', status: 'SUCCESS', response: '', exitCode: 0, ...fields };
}

function structured(output: unknown): AgyResult {
  return ok({ structuredOutput: output, response: JSON.stringify(output) });
}

describe('parseContract: valid output', () => {
  it('accepts a plain message', () => {
    const r = parseContract(structured({ message: ' Done. ', tool_calls: [] }), codexTools);
    expect(r).toEqual({
      ok: true,
      decision: {
        message: 'Done.',
        toolCalls: [],
        raw: '{"message":" Done. ","tool_calls":[]}',
        degraded: false,
      },
    });
  });

  it('accepts a tool call and normalises the arguments JSON', () => {
    const r = parseContract(
      structured({
        message: '',
        tool_calls: [{ name: 'exec_command', arguments_json: '{ "cmd" : "ls -la" }' }],
      }),
      codexTools,
    );
    expect(r.ok && r.decision.toolCalls).toEqual([
      { name: 'exec_command', argumentsJson: '{"cmd":"ls -la"}' },
    ]);
  });

  it('accepts several calls in order', () => {
    const r = parseContract(
      structured({
        message: 'Looking around',
        tool_calls: [
          { name: 'exec_command', arguments_json: '{"cmd":"ls"}' },
          { name: 'view_image', arguments_json: '{"path":"/tmp/a.png"}' },
        ],
      }),
      codexTools,
    );
    expect(r.ok && r.decision.toolCalls.map((c) => c.name)).toEqual(['exec_command', 'view_image']);
    expect(r.ok && r.decision.message).toBe('Looking around');
  });

  it('accepts structured_output delivered as a JSON string', () => {
    const r = parseContract(ok({ structuredOutput: '{"message":"hi","tool_calls":[]}' }), codexTools);
    expect(r.ok && r.decision.message).toBe('hi');
  });

  it('falls back to a ```json block in response when structured_output is missing', () => {
    const response =
      'Sure, here is my answer:\n```json\n{"message":"","tool_calls":[{"name":"exec_command","arguments_json":"{\\"cmd\\":\\"pwd\\"}"}]}\n```';
    const r = parseContract(ok({ response }), codexTools);
    expect(r.ok && r.decision.toolCalls).toEqual([{ name: 'exec_command', argumentsJson: '{"cmd":"pwd"}' }]);
    expect(r.ok && r.decision.raw).toBe(response);
  });

  it('tolerates near-misses: object arguments, "arguments" key, empty string, double encoding, null tool_calls', () => {
    const noArgsTool: ToolSpec = {
      name: 'list_agent_models',
      description: '',
      parameters: { type: 'object' },
    };
    const tools = [...codexTools, noArgsTool];
    const r = parseContract(
      structured({
        message: 'x',
        tool_calls: [
          { name: 'exec_command', arguments_json: { cmd: 'a' } },
          { name: 'exec_command', arguments: '{"cmd":"b"}' },
          { name: 'list_agent_models', arguments_json: '' },
          { name: 'exec_command', arguments_json: JSON.stringify(JSON.stringify({ cmd: 'c' })) },
        ],
      }),
      tools,
    );
    expect(r.ok && r.decision.toolCalls.map((c) => c.argumentsJson)).toEqual([
      '{"cmd":"a"}',
      '{"cmd":"b"}',
      '{}',
      '{"cmd":"c"}',
    ]);
    const nullCalls = parseContract(structured({ message: 'hi', tool_calls: null }), codexTools);
    expect(nullCalls.ok && nullCalls.decision.toolCalls).toEqual([]);
  });

  it('agrees with the schema the prompt module generates', () => {
    const schema = buildContractSchema(codexTools, { allowParallel: true }) as {
      properties: { tool_calls: { items: { properties: { name: { enum: string[] } } } } };
    };
    for (const name of schema.properties.tool_calls.items.properties.name.enum) {
      const r = parseContract(
        structured({ message: '', tool_calls: [{ name, arguments_json: '{}' }] }),
        codexTools,
      );
      // Every enum name is known to the parser; failures (if any) are about arguments, not the name.
      if (!r.ok) expect(r.error).not.toContain('not an available tool');
    }
  });
});

describe('parseContract: invalid output', () => {
  function expectInvalid(result: AgyResult, fragment: string | RegExp, tools = codexTools) {
    const r = parseContract(result, tools);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('invalid_output');
    expect(r.error).toMatch(fragment);
  }

  it('no JSON at all', () => {
    expectInvalid(ok({ response: 'I will run ls now.' }), 'not a JSON object');
  });

  it('JSON without the contract keys', () => {
    expectInvalid(structured({ answer: 'hi' }), 'must have the keys');
  });

  it('unknown tool name lists the available tools', () => {
    expectInvalid(
      structured({ message: '', tool_calls: [{ name: 'apply_patch', arguments_json: '{}' }] }),
      /`apply_patch` is not an available tool \(available: exec_command, write_stdin, view_image\)/,
    );
  });

  it('arguments_json that is not JSON', () => {
    expectInvalid(
      structured({ message: '', tool_calls: [{ name: 'exec_command', arguments_json: '{cmd: ls}' }] }),
      /`exec_command`: arguments_json is not valid JSON/,
    );
  });

  it('arguments that are not an object', () => {
    expectInvalid(
      structured({ message: '', tool_calls: [{ name: 'exec_command', arguments_json: '["ls"]' }] }),
      'must encode a JSON object',
    );
  });

  it('missing a required field (exec_command without cmd)', () => {
    expectInvalid(
      structured({
        message: '',
        tool_calls: [{ name: 'exec_command', arguments_json: '{"workdir":"/tmp"}' }],
      }),
      'tool_calls[0] `exec_command`: missing required field `cmd`',
    );
  });

  it('unknown field and wrong type', () => {
    expectInvalid(
      structured({
        message: '',
        tool_calls: [{ name: 'exec_command', arguments_json: '{"cmd":"ls","command":"ls","tty":"yes"}' }],
      }),
      /unknown field `command`.*`tty` must be boolean|`tty` must be boolean.*unknown field `command`/,
    );
  });

  it('reports which call is bad when one of several is invalid', () => {
    const r = parseContract(
      structured({
        message: '',
        tool_calls: [
          { name: 'exec_command', arguments_json: '{"cmd":"ls"}' },
          { name: 'write_stdin', arguments_json: '{"chars":"y"}' },
        ],
      }),
      codexTools,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('tool_calls[1] `write_stdin`: missing required field `session_id`');
      expect(r.error).not.toContain('tool_calls[0]');
    }
  });

  it('empty message and no calls', () => {
    expectInvalid(structured({ message: '  ', tool_calls: [] }), 'both "message" and "tool_calls" are empty');
  });

  it('wrong top-level types', () => {
    expectInvalid(
      structured({ message: 3, tool_calls: {} }),
      /"message" must be a string; "tool_calls" must be an array/,
    );
  });

  it('more than one call when parallel calls are off', () => {
    const r = createContractParser({ allowParallel: false }).parse(
      structured({
        message: '',
        tool_calls: [
          { name: 'exec_command', arguments_json: '{"cmd":"a"}' },
          { name: 'exec_command', arguments_json: '{"cmd":"b"}' },
        ],
      }),
      codexTools,
    );
    expect(!r.ok && r.error).toContain('only one tool call per turn');
  });

  it('any tool call when no tools are available', () => {
    expectInvalid(
      structured({ message: '', tool_calls: [{ name: 'exec_command', arguments_json: '{"cmd":"a"}' }] }),
      'available: none',
      [],
    );
  });
});

describe('classifyAgyFailure', () => {
  const failed = (fields: Partial<AgyResult>): AgyResult => ok({ status: 'ERROR', exitCode: 1, ...fields });

  it('success needs no classification', () => {
    expect(classifyAgyFailure(ok())).toBeUndefined();
  });

  it.each([
    ['authentication required: run agy login', 'auth_required'],
    ['You are not signed in', 'auth_required'],
    ['RESOURCE_EXHAUSTED: quota exceeded for this plan', 'quota_exhausted'],
    ['429 Too Many Requests', 'quota_exhausted'],
    ['unknown model "gemini-9"', 'unknown_model'],
    ['model gemini-9 not found', 'unknown_model'],
  ])('%s -> fatal %s', (error, code) => {
    const c = classifyAgyFailure(failed({ error }));
    expect(c?.kind).toBe('agy_error_fatal');
    expect(c?.code).toBe(code);
    expect(c?.message).toContain(error);
  });

  it('finds the reason in stderr too', () => {
    expect(classifyAgyFailure(failed({ stderrTail: 'Error: authentication required' }))?.code).toBe(
      'auth_required',
    );
  });

  it('real agy 1.5.32 samples (spike S0): AGY_ERROR retryable=false is fatal; auth timeout is auth_required', () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/agy/1.5.32');
    const planStderr = readFileSync(path.join(dir, 'plan-model-missing.stderr.txt'), 'utf8');
    const plan = classifyAgyFailure(failed({ exitCode: 3, error: 'internal error', stderrTail: planStderr }));
    expect(plan?.kind).toBe('agy_error_fatal');
    expect(plan?.message).toContain('plan model not specified');
    expect(parseAgyErrorLine(planStderr)).toMatchObject({ retryable: false, error_code: 2 });

    const authStderr = readFileSync(path.join(dir, 'auth-required.stderr.txt'), 'utf8');
    const auth = classifyAgyFailure(
      failed({ error: 'authentication failed or timed out', stderrTail: authStderr }),
    );
    expect(auth?.code).toBe('auth_required');
  });

  it('AGY_ERROR retryable=true stays retryable; junk AGY_ERROR lines are ignored', () => {
    const line = 'AGY_ERROR: {"short_error":"backend unavailable","retryable":true}';
    expect(classifyAgyFailure(failed({ exitCode: 3, stderrTail: line }))?.kind).toBe('agy_error_retryable');
    expect(parseAgyErrorLine('AGY_ERROR: {nope')).toBeUndefined();
    expect(parseAgyErrorLine(undefined)).toBeUndefined();
  });

  it('INVALID status and exit code 2 are fatal', () => {
    expect(classifyAgyFailure(failed({ status: 'INVALID' }))?.kind).toBe('agy_error_fatal');
    expect(classifyAgyFailure(failed({ exitCode: 2, error: 'unsupported content block' }))?.kind).toBe(
      'agy_error_fatal',
    );
  });

  it('other errors, interruptions and a missing result are retryable', () => {
    expect(classifyAgyFailure(failed({ error: 'internal error' }))?.kind).toBe('agy_error_retryable');
    expect(classifyAgyFailure(failed({ status: 'INTERRUPTED' }))?.kind).toBe('agy_error_retryable');
    const synthetic = classifyAgyFailure(ok({ synthetic: true, exitCode: null }));
    expect(synthetic?.kind).toBe('agy_error_retryable');
    expect(synthetic?.message).toContain('without a result');
  });

  it('parseContract passes the classification through', () => {
    const r = parseContract(failed({ error: 'quota exceeded' }), codexTools);
    expect(r).toMatchObject({ ok: false, kind: 'agy_error_fatal' });
  });
});

describe('repairNote and degradedDecision', () => {
  it('repair note carries the error and restates the format', () => {
    const note = createContractParser().repairNote(
      'tool_calls[0] `exec_command`: missing required field `cmd`',
    );
    expect(note).toContain('missing required field `cmd`');
    expect(note).toContain('"arguments_json"');
    expect(note).toBe(repairNote('tool_calls[0] `exec_command`: missing required field `cmd`'));
  });

  it('degraded decision uses the JSON message when present', () => {
    const d = degradedDecision(
      structured({
        message: 'I wanted to run something',
        tool_calls: [{ name: 'bad', arguments_json: '{}' }],
      }),
    );
    expect(d).toMatchObject({ message: 'I wanted to run something', toolCalls: [], degraded: true });
  });

  it('degraded decision falls back to the raw text, then to a notice', () => {
    expect(degradedDecision(ok({ response: 'plain words' })).message).toBe('plain words');
    expect(degradedDecision(ok({ response: '', error: 'boom' })).message).toContain('boom');
    expect(degradedDecision(ok({ response: '' })).message).toContain('no usable answer');
  });
});

describe('extractJsonObject', () => {
  it('prefers the contract-shaped object over others', () => {
    const text = 'config {"a":1} then {"message":"m","tool_calls":[]}';
    expect(extractJsonObject(text)).toEqual({ value: { message: 'm', tool_calls: [] }, source: 'scan' });
  });

  it('ignores braces inside strings', () => {
    const text = 'x {"message":"use } and { freely","tool_calls":[]} y';
    expect(extractJsonObject(text)?.value).toEqual({ message: 'use } and { freely', tool_calls: [] });
  });

  it('returns undefined for no JSON', () => {
    expect(extractJsonObject('nothing here')).toBeUndefined();
    expect(extractJsonObject('')).toBeUndefined();
  });
});

describe('validateArguments', () => {
  it('skips schemas ajv cannot compile instead of blocking the call', () => {
    expect(validateArguments({ type: 'object', properties: { a: { $ref: '#/missing' } } }, { a: 1 })).toEqual(
      [],
    );
  });

  it('tolerates an unknown $schema', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['x'],
    };
    expect(validateArguments(schema, {})).toEqual(['missing required field `x`']);
  });
});
