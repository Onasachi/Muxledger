/** An expected refusal, safe to show to API callers. */
export class LedgerError extends Error {
  override readonly name = 'LedgerError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Error codes and the HTTP status they map to. */
export const ERROR_STATUS = {
  invalid_request: 400,
  invalid_amount: 400,
  invalid_destination: 400,
  signature_invalid: 400,
  idempotency_key_required: 400,
  unauthorized: 401,
  forbidden: 403,
  invitation_required: 403,
  invitation_invalid: 403,
  not_found: 404,
  customer_not_found: 404,
  asset_not_found: 404,
  withdrawal_not_found: 404,
  transfer_not_found: 404,
  suspense_not_found: 404,
  account_not_found: 404,
  request_not_found: 404,
  asset_ambiguous: 409,
  asset_disabled: 409,
  customer_exists: 409,
  customer_disabled: 409,
  already_assigned: 409,
  already_paid: 409,
  insufficient_funds: 409,
  withdrawals_paused: 409,
  books_mismatch: 409,
  books_short: 409,
  use_internal_transfer: 409,
  muxed_ids_exhausted: 409,
  limit_reached: 409,
  account_exists: 409,
  already_set_up: 409,
  not_set_up: 409,
  request_closed: 409,
  fees_unpaid: 409,
  no_pooled_account: 409,
  idempotency_key_reused: 422,
  rate_limited: 429,
  internal: 500,
  unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;
