import type { AgyMode } from '../types/index.js';

/**
 * Keys we may write to the `--settings` file. agy exits 1 with "unknown setting" on any key it does
 * not know, so this list only grows after the spike confirms a key (task T12).
 *
 * - agentMode: documented (the `-p` default is `auto` when it is unset). Pending spike: `settings`.
 */
export const KNOWN_SETTINGS_KEYS: readonly string[] = ['agentMode'];

export function buildSettings(mode: AgyMode, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const unknown = Object.keys(extra).filter((k) => !KNOWN_SETTINGS_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(
      `guard: refusing to write unverified agy settings key(s): ${unknown.join(', ')} ` +
        `(agy exits on unknown keys; add them to KNOWN_SETTINGS_KEYS after the spike confirms them)`,
    );
  }
  // agentMode follows the run mode; an explicit extra value cannot loosen plan mode.
  const settings: Record<string, unknown> = { ...extra };
  if (mode === 'plan') settings.agentMode = 'plan';
  return settings;
}
