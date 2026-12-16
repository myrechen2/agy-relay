/** Errors that cross module boundaries. `code` maps to a Responses error code in the codec/http layer. */
export type RelayErrorCode =
  | 'quota_exhausted'
  | 'auth_required'
  | 'unknown_model'
  | 'agy_timeout'
  | 'agy_failed'
  | 'contract_failed'
  | 'guard_abort'
  | 'bad_request'
  | 'unauthorized'
  | 'queue_timeout'
  | 'internal';

export class RelayError extends Error {
  readonly code: RelayErrorCode;
  readonly detail?: unknown;

  constructor(code: RelayErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = 'RelayError';
    this.code = code;
    this.detail = detail;
  }
}

/** How each RelayError reaches Codex (verified behaviour, see docs/03 §1 V7). */
export function responsesErrorCodeFor(code: RelayErrorCode): string {
  switch (code) {
    case 'quota_exhausted':
    case 'queue_timeout':
      return 'rate_limit_exceeded';
    case 'bad_request':
    case 'unknown_model':
      return 'invalid_request';
    default:
      return 'server_error';
  }
}
