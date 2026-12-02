<!-- Copied from docs/guides/errors-and-retries.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Errors and retries

Money calls fail in two ways: the API says no, or nobody knows what happened. The first is an answer; the second is
handled by repeating the call with the same idempotency key.

## Idempotency keys

Every call that changes something carries an `Idempotency-Key` (in the SDK, `{ idempotencyKey }`):

- Repeating a request with the same key returns the first answer, with `Idempotent-Replayed: true`, and does nothing
  else. That is what makes a retry safe.
- **Derive it from your own data**: `signup-${user.id}`, `order-${order.id}`, `payout-${request.id}`. Then it survives a
  crash of your process, a deploy, a second click. Without one, the SDK makes a random key, which protects its own retries
  and nothing else.
- A key belongs to one endpoint. Using it for a different request is refused with `idempotency_key_reused`.
- A request that was **refused** leaves no trace and can be repeated with the same key once the cause is fixed. One that
  was **accepted** keeps its answer: after a payout has failed, a new attempt needs a new key.
- Keys are 1 to 255 characters, and do not expire.

## What the SDK retries

Network failures, timeouts (15 seconds by default), `429` and `5xx` are tried again, three more times by default, with
growing pauses, and always with the same key. A `Retry-After` is respected.

```ts
const mux = new MuxLedger({ baseUrl, apiKey, timeoutMs: 15_000, maxRetries: 3 });
```

Redirects are never followed: the API key would go wherever they lead. A redirect fails with `unexpected_redirect`,
which usually means the `baseUrl` is wrong (`http` instead of `https`, for instance).

## What it throws

```ts
import { MuxLedgerConnectionError, MuxLedgerError } from '@muxledger/sdk';

try {
  await mux.withdrawals.create(params, { idempotencyKey: `payout-${request.id}` });
} catch (error) {
  if (error instanceof MuxLedgerError) {
    // The API refused: nothing happened.
    error.status; // 409
    error.code; // 'insufficient_funds': stable, branch on this
    error.details; // { available: '1200' }
    error.requestId; // for the operator's logs
  } else if (error instanceof MuxLedgerConnectionError) {
    // No answer, even after retrying. It may or may not have happened:
    // call again later, with the same key.
  } else {
    throw error;
  }
}
```

Codes are stable; messages are for people and can change.

| Code                                  | Means                                                               | Do                                            |
| ------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------- |
| `unauthorized`, `forbidden`           | Wrong key, or a key without the scope (`read`, `write`, `withdraw`) | Fix the configuration                         |
| `invalid_request`, `invalid_amount`   | Something in the request is not as described                        | Fix the request. Amounts: digits only         |
| `invalid_destination`                 | Not a Stellar address that can receive a payout                     | Ask the customer again                        |
| `idempotency_key_required`            | A change without a key                                              | Add one                                       |
| `insufficient_funds`                  | Not enough **available**                                            | Show `details.available`                      |
| `customer_disabled`, `asset_disabled` | Switched off                                                        | Tell the customer, or staff                   |
| `asset_ambiguous`                     | Two listed assets share that code                                   | Name it `CODE:ISSUER` or by contract          |
| `withdrawals_paused`                  | Payouts are stopped                                                 | Retry later, and tell the customer it is late |
| `use_internal_transfer`               | Paying out to an address of the same pool                           | Make a [transfer](transfers.md)               |
| `customer_exists`                     | That `external_ref` is taken                                        | Look the customer up instead                  |
| `idempotency_key_reused`              | The key was used for a different request                            | Your keys are not unique enough               |
| `rate_limited`                        | Too many requests                                                   | The SDK waits and retries                     |

Every code, and the failure codes of payouts, are in the [API reference](api.md#conventions).

## Amounts

Amounts are integers in the asset's smallest unit (Stellar assets have 7 decimals: `250000000` is 25). The API takes
them as strings of digits; the SDK also takes `bigint`, and returns strings. JSON numbers, decimals, signs, exponents
and leading zeros are refused, because a number cannot hold every amount exactly.

```ts
const amount = 25n * 10n ** 7n; // 25 USDC
```
