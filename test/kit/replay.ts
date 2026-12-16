/**
 * Replay (T14): turns a recording made with `agy-relay serve --record` into a fake-agy scenario, so a real
 * agy session can be re-run offline against the relay (for regressions after prompt/contract changes).
 *
 *   const rec = readRecording('recordings/20261216T180000Z-req_abc');
 *   const h = await startRelay({ scenario: scenarioFromRecording(rec) });
 *   await h.post(rec.request.body);
 */
import type { Recording } from '../../src/ops/index.js';
import type { FakeAgyRun, FakeAgyScenario, FakeAgyStep } from './fake-agy.js';

export function scenarioFromRecording(rec: Recording): FakeAgyScenario {
  const runs: FakeAgyRun[] = rec.attempts.map((lines) => {
    const steps: FakeAgyStep[] = lines.map((line) => {
      if (line && typeof line === 'object' && 'relay_stderr' in line) {
        return { stderr: String((line as { relay_stderr: unknown }).relay_stderr) };
      }
      return typeof line === 'string' ? { raw: `${line}\n` } : { event: withReplayCwd(line) };
    });
    return { steps, exitCode: 0 };
  });
  if (runs.length === 0) throw new Error(`recording ${rec.dir} has no agy attempts`);
  return { description: `replay of ${rec.dir}`, runs };
}

/** The recorded init.cwd is the old isolated dir; point it at the replay's own dir so the guard accepts it. */
function withReplayCwd(line: unknown): unknown {
  if (!line || typeof line !== 'object') return line;
  const ev = line as { event?: unknown; init?: Record<string, unknown> };
  if (ev.event !== 'init' || !ev.init || typeof ev.init.cwd !== 'string') return line;
  return { ...ev, init: { ...ev.init, cwd: '{{cwd}}' } };
}
