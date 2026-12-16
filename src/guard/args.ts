import type { AgyRunSpec } from '../types/index.js';

/**
 * Flags the relay must never pass to agy (CLAUDE.md, ADR-000, ADR-003):
 * - --dangerously-skip-permissions: auto-approves agy's own tools.
 * - -p/--print/--prompt: print mode without stream-json input; with no mode it defaults to `auto`.
 * - --add-dir: would expose another directory (e.g. the user's repo) to agy.
 * - --remote-agent / --remote-control: runs or exposes the session elsewhere.
 * - -c/--continue, -r/--resume/--conversation are allowed only via AgyRunSpec.conversationId.
 */
const FORBIDDEN = new Map<string, string>([
  ['--dangerously-skip-permissions', 'auto-approves agy tool use'],
  ['-p', 'print mode is never used; prompts go over stream-json stdin'],
  ['--print', 'print mode is never used; prompts go over stream-json stdin'],
  ['--prompt', 'print mode is never used; prompts go over stream-json stdin'],
  ['-i', 'interactive mode'],
  ['--prompt-interactive', 'interactive mode'],
  ['--add-dir', 'would expose another directory to agy'],
  ['--remote-agent', 'runs the session on remote agents'],
  ['--remote-control', 'exposes the session remotely'],
  ['--hub', 'starts a web UI'],
  ['-c', 'continues an unrelated conversation'],
  ['--continue', 'continues an unrelated conversation'],
  ['--disable-slash-commands', 'makes --mode plan a no-op (spike S0 run 1)'],
]);

/** Flags the guard owns; extra args must not override them. */
const GUARD_OWNED = new Set(['--mode', '--sandbox', '--settings']);

export interface ArgProblem {
  arg: string;
  reason: string;
}

function flagName(arg: string): string {
  const eq = arg.indexOf('=');
  return eq > 0 ? arg.slice(0, eq) : arg;
}

/** Problems with a full agy argv or with `agy.extraArgs`. Empty = safe. */
export function findForbiddenArgs(args: readonly string[], opts: { extra?: boolean } = {}): ArgProblem[] {
  const out: ArgProblem[] = [];
  for (const arg of args) {
    const name = flagName(arg);
    const reason = FORBIDDEN.get(name);
    if (reason) out.push({ arg, reason });
    else if (opts.extra && GUARD_OWNED.has(name)) {
      out.push({ arg, reason: 'set by the guard; configure agy.mode / agy.sandbox instead' });
    }
  }
  return out;
}

export function assertSafeAgyArgs(args: readonly string[]): void {
  const problems = findForbiddenArgs(args);
  if (problems.length > 0) {
    throw new Error(
      `guard: refusing to start agy with ${problems.map((p) => `${p.arg} (${p.reason})`).join('; ')}`,
    );
  }
}

/**
 * The isolation-related part of the agy command line, in a fixed order. The backend adds the
 * transport flags (--input-format/--output-format stream-json, --model, --json-schema, ...).
 */
export function guardArgs(spec: Pick<AgyRunSpec, 'mode' | 'sandbox' | 'settingsPath'>): string[] {
  // agy's --mode accepts accept-edits|auto|plan; it has no "default". 'default' therefore omits the flag,
  // which leaves agy on its own default. Revisit with the spike results (T12) before anyone uses it.
  const args: string[] = spec.mode === 'plan' ? ['--mode', 'plan'] : [];
  if (spec.sandbox) args.push('--sandbox');
  if (spec.settingsPath) args.push('--settings', spec.settingsPath);
  // No --disable-slash-commands: agy 1.5.32 then ignores --mode plan (spike S0 run 1, ADR-003 layer 5).
  return args;
}
