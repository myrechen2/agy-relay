/**
 * Classifies an unsuccessful agy run: retry (transient) or give up (quota, login, unknown model).
 * The error texts are from third-party reports and agy docs; the exact wording is still to be
 * confirmed by the spike (docs/03 §2.4 Q1). Keep the patterns broad and in one place.
 */
import type { AgyResult, ContractFailureKind, RelayErrorCode } from '../types/index.js';

export interface AgyFailure {
  kind: Exclude<ContractFailureKind, 'invalid_output'>;
  /** The RelayError code relay-core should raise if it gives up. */
  code: RelayErrorCode;
  message: string;
}

const AUTH =
  /authentication required|not (?:logged|signed) in|unauthenticated|please (?:run )?[`'"]?agy login|login required|sign in (?:first|again)|credentials? (?:expired|missing|not found)/i;
const QUOTA =
  /quota|rate[ _-]?limit|resource[ _]?exhausted|usage limit|too many requests|\b429\b|limit (?:reached|exceeded)|exceeded your/i;
const UNKNOWN_MODEL =
  /unknown model|invalid model|model [^\n]{0,80}?(?:not found|not supported|not available|unavailable|does not exist)|unsupported model/i;

const MAX_MESSAGE = 600;

function shorten(text: string): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > MAX_MESSAGE ? `${t.slice(0, MAX_MESSAGE)}…` : t;
}

/** undefined when the run succeeded and its output should be parsed. */
export function classifyAgyFailure(result: AgyResult): AgyFailure | undefined {
  if (result.status === 'SUCCESS' && !result.synthetic) return undefined;

  const detail = [result.error, result.stderrTail, result.status === 'SUCCESS' ? '' : result.response]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');
  const what = result.synthetic
    ? `agy exited (code ${result.exitCode ?? 'killed'}) without a result`
    : `agy finished with status ${result.status}`;
  const message = shorten(detail ? `${what}: ${detail}` : what);

  if (AUTH.test(detail)) return { kind: 'agy_error_fatal', code: 'auth_required', message };
  if (QUOTA.test(detail)) return { kind: 'agy_error_fatal', code: 'quota_exhausted', message };
  if (UNKNOWN_MODEL.test(detail)) return { kind: 'agy_error_fatal', code: 'unknown_model', message };
  // Exit code 2 = command line or input rejected; INVALID = bad input. A retry sends the same thing.
  if (result.status === 'INVALID' || result.exitCode === 2) {
    return { kind: 'agy_error_fatal', code: 'agy_failed', message };
  }
  return { kind: 'agy_error_retryable', code: 'agy_failed', message };
}
