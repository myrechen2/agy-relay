/**
 * Builds the agy command line for one run (ADR-001) and refuses flags the relay must never pass
 * (CLAUDE.md, ADR-000, ADR-003). The prompt never goes on the command line: it is sent on stdin.
 */
import { RelayError } from '../types/index.js';
import type { AgyRunSpec, Effort } from '../types/index.js';

const EFFORTS: readonly Effort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Never allowed anywhere on the command line. Names are without dashes: agy parses flags with Go's `flag`
 * package, where `-print` and `--print` are the same flag.
 */
const FORBIDDEN_FLAGS = new Set([
  'p',
  'print',
  'prompt',
  'i',
  'prompt-interactive',
  'dangerously-skip-permissions',
  'add-dir',
  'c',
  'continue',
  'hub',
  'remote-agent',
  'remote-control',
]);

/** Set by buildRunArgs from the spec; extraArgs must not override them. */
const MANAGED_FLAGS = new Set([
  'input-format',
  'output-format',
  'disable-slash-commands',
  'mode',
  'sandbox',
  'model',
  'effort',
  'settings',
  'json-schema',
  'conversation',
  'r',
  'resume',
]);

function flagName(arg: string): string | null {
  if (!arg.startsWith('-') || arg === '-' || arg === '--') return null;
  return arg.replace(/^-+/, '').split('=')[0] ?? null;
}

/** Throws if any argument is a forbidden flag. */
export function assertSafeArgs(args: readonly string[]): void {
  for (const a of args) {
    const name = flagName(a);
    if (name !== null && FORBIDDEN_FLAGS.has(name)) {
      throw new RelayError('internal', `refusing to pass ${a} to agy (see CLAUDE.md and ADR-003)`);
    }
  }
}

function checkValue(flag: string, value: string): string {
  if (value === '' || value.startsWith('-') || /[\r\n\0]/.test(value)) {
    throw new RelayError('internal', `invalid value for ${flag}: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Arguments for a one-shot stream-json run. `spec.mode === 'default'` passes no `--mode`, which leaves agy on
 * its own default (documented as `auto` for print mode); only use it with the guard's isolation in place.
 */
export function buildRunArgs(spec: AgyRunSpec, extraArgs: readonly string[] = []): string[] {
  for (const a of extraArgs) {
    const name = flagName(a);
    if (name !== null && MANAGED_FLAGS.has(name)) {
      throw new RelayError('internal', `agy.extraArgs must not set ${a}; it comes from the run spec`);
    }
  }
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
  ];
  if (spec.mode === 'plan') args.push('--mode', 'plan');
  if (spec.sandbox) args.push('--sandbox');
  if (spec.model) args.push('--model', checkValue('--model', spec.model));
  if (spec.effort) {
    if (!EFFORTS.includes(spec.effort)) throw new RelayError('internal', `invalid effort ${spec.effort}`);
    args.push('--effort', spec.effort);
  }
  if (spec.settingsPath) args.push('--settings', checkValue('--settings', spec.settingsPath));
  if (spec.jsonSchemaPath) args.push('--json-schema', checkValue('--json-schema', spec.jsonSchemaPath));
  if (spec.conversationId) args.push('--conversation', checkValue('--conversation', spec.conversationId));
  args.push(...extraArgs);
  assertSafeArgs(args);
  return args;
}

/** The single stdin line that carries the prompt. Ends with "\n"; the caller closes stdin after it. */
export function stdinLineFor(prompt: string): string {
  return JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
}
