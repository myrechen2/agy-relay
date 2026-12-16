/** Tool allowlist (docs/02 §6.3). Works on ToolSpec so it does not depend on the codec. */
import type { ToolSpec } from '../types/index.js';

/**
 * Keeps only tools whose name is in `allow`, in the order Codex sent them, dropping duplicates.
 * Namespace tools arrive flattened as "ns.fn"; allow them by full name, or with "ns.*".
 */
export function applyToolAllowlist(tools: readonly ToolSpec[], allow: readonly string[]): ToolSpec[] {
  const exact = new Set(allow.filter((a) => !a.endsWith('.*')));
  const prefixes = allow.filter((a) => a.endsWith('.*')).map((a) => a.slice(0, -1));
  const seen = new Set<string>();
  const out: ToolSpec[] = [];
  for (const t of tools) {
    if (seen.has(t.name)) continue;
    if (exact.has(t.name) || prefixes.some((p) => t.name.startsWith(p))) {
      seen.add(t.name);
      out.push(t);
    }
  }
  return out;
}
