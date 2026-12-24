<!-- Copied from docs/api.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# API

JSON over HTTP. The machine-readable description is at `GET /openapi.json`. A typed client is
in [`packages/sdk-js`](https://github.com/Onasachi/Muxledger/blob/main/packages/sdk-js/README.md).

## Conventions

**Authentication.** `Authorization: Bearer mxl_...`. A key belongs to one tenant and has one
or more scopes:

| Scope      | Allows                                                                                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`     | Reading everything of the tenant                                                                                                                           |
| `write`    | Asking customers for accounts, payments, backup devices and allowances; who pays the fees; webhooks. With a pooled account: customers, transfers, suspense |
| `withdraw` | With a pooled account only: payouts, pausing and resuming them                                                                                             |

Scopes do not include each other. A backend has `read` and `write`, and with a pooled account `withdraw` for
payouts; a support tool needs `read` and perhaps `write`. A business without a pooled account cannot have a key with
`withdraw`: its customers approve every payment themselves ([Accounts customers hold](self-custody.md)). The calls
of pooled accounts (customers, transfers, payouts, suspense, reconciliation) answer it `409`, `no_pooled_account`.

**Amounts** are strings of digits, in the asset's smallest unit. Stellar assets have 7
decimals, so `"250000000"` is 25. JSON numbers are refused, because they cannot hold every
amount exactly. So are decimals, signs, exponents and leading zeros.

**IDs.** `muxed_id` is an unsigned 64-bit integer, as a string. Do not turn it into a
JavaScript number.

**Assets** are named by code (`USDC`), by `CODE:ISSUER`, by contract address, or `native`.
Codes are not unique on Stellar: if two listed assets share one, the code alone is refused
with `asset_ambiguous`.

**Idempotency.** Every call that changes something needs an `Idempotency-Key` header of 1 to
255 characters. Repeating a request with the same key returns the first answer, with
`Idempotent-Replayed: true`, and does nothing else. Using a key for a different request is
refused. A request that was _refused_ leaves no trace and can be repeated with the same key.
Derive keys from your own data (an order ID), so that they survive a crash of your process.
Keys do not expire. A key belongs to one endpoint. Pausing takes effect every time, also under a key that was used before.

**Paging.** Lists take `limit` (1 to 200, default 50) and `cursor`, and return `next_cursor`,
which is null on the last page.

**Errors.**

```json
{
  "error": {
    "code": "insufficient_funds",
    "message": "not enough available balance",
    "details": { "available": "1200" }
  },
  "request_id": "req-4f"
}
```

| Status | Codes                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `invalid_request` `invalid_amount` `invalid_destination` `signature_invalid` `idempotency_key_required`                                                                                                                                                                                                                                                                  |
| 401    | `unauthorized`                                                                                                                                                                                                                                                                                                                                                           |
| 403    | `forbidden`                                                                                                                                                                                                                                                                                                                                                              |
| 404    | `not_found` `account_not_found` `request_not_found` `customer_not_found` `asset_not_found` `withdrawal_not_found` `transfer_not_found` `suspense_not_found`                                                                                                                                                                                                              |
| 409    | `insufficient_funds` `account_exists` `already_set_up` `not_set_up` `request_closed` `fees_unpaid` `no_pooled_account` `asset_disabled` `asset_ambiguous` `limit_reached`; of pooled accounts: `customer_exists` `customer_disabled` `already_assigned` `already_paid` `withdrawals_paused` `books_mismatch` `books_short` `use_internal_transfer` `muxed_ids_exhausted` |
| 422    | `idempotency_key_reused`                                                                                                                                                                                                                                                                                                                                                 |
| 429    | `rate_limited` (see `Retry-After`)                                                                                                                                                                                                                                                                                                                                       |
| 500    | `internal`                                                                                                                                                                                                                                                                                                                                                               |
| 503    | `unavailable`: this server has no signing page, so it offers no accounts that customers hold                                                                                                                                                                                                                                                                             |

Codes are stable. Messages are for humans and can change.

## Endpoints

| Method | Path                                    | Scope    |                                                                                                            |
| ------ | --------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| POST   | `/v1/customers`                         | write    | Create a customer and their `W...` address                                                                 |
| GET    | `/v1/customers`                         | read     | List; `match` finds exactly one reference, address or ID, `search` also part of a reference                |
| GET    | `/v1/customers/:id`                     | read     | Customer and address                                                                                       |
| PATCH  | `/v1/customers/:id`                     | write    | `{"status": "active" \| "disabled"}`. Deposits to a disabled customer go to suspense.                      |
| GET    | `/v1/customers/:id/balances`            | read     | Balance, held and available, per asset                                                                     |
| GET    | `/v1/customers/:id/entries`             | read     | Ledger history; filter with `asset`                                                                        |
| POST   | `/v1/transfers`                         | write    | Move money between two customers                                                                           |
| GET    | `/v1/transfers/:id`                     | read     |                                                                                                            |
| POST   | `/v1/withdrawals`                       | withdraw | Pay out                                                                                                    |
| GET    | `/v1/withdrawals`                       | read     | List; filter with `status`, `customer_id`                                                                  |
| GET    | `/v1/withdrawals/:id`                   | read     |                                                                                                            |
| POST   | `/v1/withdrawals/pause`                 | withdraw | `{"reason": "..."}`. Stops all payouts.                                                                    |
| POST   | `/v1/withdrawals/resume`                | withdraw | `{"since": "..."}`, as `/v1/status` has it. Refused if they were stopped again since.                      |
| GET    | `/v1/suspense`                          | read     | Unassigned deposits; `status=assigned` for past ones                                                       |
| POST   | `/v1/suspense/:id/assign`               | write    | `{"customer_id": "..."}`. Once per deposit.                                                                |
| GET    | `/v1/reconciliation`                    | read     | Latest result per asset                                                                                    |
| GET    | `/v1/reconciliation/history`            | read     | `only=mismatch` for mismatches                                                                             |
| POST   | `/v1/reconciliation/run`                | write    | Ask for one now                                                                                            |
| GET    | `/v1/assets`                            | read     | Listed assets and what the books hold of each                                                              |
| GET    | `/v1/unlisted-tokens`                   | read     | Other tokens somebody sent to the pool                                                                     |
| GET    | `/v1/ignored-events`                    | read     | The latest payments in them; filter with `tx_hash`, `token`                                                |
| GET    | `/v1/webhooks/deliveries`               | read     | Filter with `status`                                                                                       |
| POST   | `/v1/webhooks/deliveries/:id/redeliver` | write    |                                                                                                            |
| GET    | `/v1/status`                            | read     | Ingestion lag, pause state, open work                                                                      |
| POST   | `/v1/accounts`                          | write    | An account that only the customer controls, and its set-up link ([self-custody.md](self-custody.md))       |
| GET    | `/v1/accounts`                          | read     | List; filter with `external_ref`, `kind`                                                                   |
| GET    | `/v1/accounts/:id`                      | read     | Whether the customer made it, and its address                                                              |
| GET    | `/v1/accounts/:id/balances`             | read     | What it holds, read from the network                                                                       |
| GET    | `/v1/accounts/:id/deposits`             | read     | What arrived in it                                                                                         |
| POST   | `/v1/accounts/:id/set-up-links`         | write    | A new set-up link                                                                                          |
| POST   | `/v1/accounts/:id/device-links`         | write    | A link to add a backup device                                                                              |
| POST   | `/v1/accounts/:id/payments`             | write    | Ask the customer to approve a payment                                                                      |
| GET    | `/v1/payments`                          | read     | List; filter with `account_id`                                                                             |
| GET    | `/v1/payments/:id`                      | read     |                                                                                                            |
| POST   | `/v1/payments/:id/cancel`               | write    | Call off one that still waits                                                                              |
| POST   | `/v1/accounts/:id/allowances`           | write    | Ask the customer for an allowance ([self-custody.md](self-custody.md#allowances))                          |
| GET    | `/v1/accounts/:id/allowances`           | read     | Its allowances, newest first                                                                               |
| GET    | `/v1/allowances/:id`                    | read     | `waiting`, `submitted`, `active` (with `rule_id`), `ended`, `declined`, `failed`, `cancelled` or `expired` |
| POST   | `/v1/allowances/:id/end-links`          | write    | A link for the customer to end one that is active                                                          |
| GET    | `/v1/fee-account`                       | read     | Where the fees of your customers come from                                                                 |
| PATCH  | `/v1/fee-account`                       | write    | Who pays the network fees: `business` or `customer`                                                        |

Without authentication: `GET /healthz` (the process runs), `GET /readyz` (it reaches the
database), `GET /openapi.json`, and, if `PUBLIC_PAY=true`, `GET /v1/public/pay/:address`, which
tells a payer who knows a deposit address the business's name and the assets it takes.

### Create a customer

```http
POST /v1/customers
Idempotency-Key: signup-8841

{ "external_ref": "user_8841" }
```

```json
{
  "customer_id": "01a22486-e85e-78ea-bf5f-3e22ded88d28",
  "external_ref": "user_8841",
  "address_w": "WDOROGOUTWNWG4KHCSXJEWA7XFMAQIZ6N4QCSVTXP6LPZRHSJ22KAAAAAFMSEC6SKU7SQ",
  "muxed_id": "1482334917205",
  "status": "active",
  "created_at": "2026-11-28T23:40:21.114Z"
}
```

The address never changes and works for every listed asset. IDs are the number of the customer, from 1
per tenant, followed by nine random digits; 0 is reserved and means nobody.

### Transfer

```http
POST /v1/transfers
Idempotency-Key: order-551

{
  "from_customer_id": "01a22486-...",
  "to_customer_id": "01a22487-...",
  "asset": "USDC",
  "amount": "5000000",
  "memo": "order 551"
}
```

Instant, free, no chain transaction. `"from_customer_id": "fees"` moves fees you collected.

### Pay out

```http
POST /v1/withdrawals
Idempotency-Key: payout-9920

{
  "customer_id": "01a22486-...",
  "asset": "USDC",
  "amount": "250000000",
  "destination": "GBYQCKXH...",
  "fee": "100000"
}
```

`destination` is a `G`, `M`, `C` or `W` address. `fee` is optional, kept by you, and charged
on top of `amount`, only if the payout succeeds. The answer comes at once with status
`pending`; follow it with webhooks or by polling.

| Status      | Meaning                                                    |
| ----------- | ---------------------------------------------------------- |
| `pending`   | Queued. The amount is held.                                |
| `submitted` | Signed. It can happen from now on and cannot be cancelled. |
| `confirmed` | Seen on-chain. Final, unless `event.voided` says otherwise |
| `failed`    | Will not happen. The hold is released. Final.              |

`tx_hash` appears once a transaction was sent, if it is known, and is final when the payout is
`confirmed`.

`submitted` usually lasts a few seconds. If something goes wrong on the way, it lasts until
the signature has expired and the outcome is certain: some minutes, or longer while payouts
are paused or the books do not match the chain. Do not pay a customer some other way in the
meantime.

| `error.code` of a failed payout |                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| `destination_not_found`         | The account does not exist, or no contract lives at that address on this network                  |
| `destination_requires_memo`     | The account asks for a memo (SEP-29), which a contract call cannot carry. Use its `M...` address. |
| `destination_no_trustline`      | The destination does not hold this asset                                                          |
| `destination_limit`             | It cannot hold this amount                                                                        |
| `not_authorized`                | The issuer has not authorized one side                                                            |
| `transfer_limit_exceeded`       | Above the on-chain limit per transfer                                                             |
| `window_limit_exceeded`         | Above what is left of the on-chain rolling limit                                                  |
| `destination_not_allowed`       | Not on the on-chain allow-list                                                                    |
| `simulation_failed`             | Refused before it was signed; see the message                                                     |
| `already_paid`                  | A payout with this key was made before, on other terms; see the message                           |
| `rejected`, `failed_on_chain`   | Signed several times, refused or failed on-chain every time; see the message                      |
| `not_landed`                    | Signed several times, never landed                                                                |
| `cancelled`                     | By an operator, before it was signed                                                              |

Paying another customer of the same pool is refused with `use_internal_transfer`.

## Webhooks

| Type                                                                                                                                                                                                        | When                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account.ready`, `payment.confirmed`, `payment.failed`, `payment.declined`, `device.added`, `deposit.received`, `fees.low`, `allowance.active`, `allowance.ended`, `allowance.declined`, `allowance.failed` | Of accounts that customers hold: [self-custody.md](self-custody.md)                                                                                                                                                                                                                                                                                                   |
| `deposit.credited`                                                                                                                                                                                          | A deposit was credited to a customer, on arrival or from suspense                                                                                                                                                                                                                                                                                                     |
| `deposit.suspense`                                                                                                                                                                                          | A deposit arrived that belongs to nobody                                                                                                                                                                                                                                                                                                                              |
| `withdrawal.confirmed`                                                                                                                                                                                      | A payout was seen on-chain                                                                                                                                                                                                                                                                                                                                            |
| `withdrawal.failed`                                                                                                                                                                                         | A payout will not happen                                                                                                                                                                                                                                                                                                                                              |
| `reconciliation.mismatch`                                                                                                                                                                                   | Books and chain disagree: by `difference`, or about `events` (then `difference` can be 0)                                                                                                                                                                                                                                                                             |
| `outflow.unexpected`                                                                                                                                                                                        | Money left the pool that MuxLedger did not send, or a payout was made that nobody reported (`kind: unreported`). `withdrawal_id` if it looks like one of yours.                                                                                                                                                                                                       |
| `event.voided`                                                                                                                                                                                              | A deposit or a payout that was reported before never happened, and an operator undid it. What really happened instead is reported as usual. `unfunded_payouts` are those that hold what the customer owes now, and that wait for an operator. A payout (`reopened`) is open again, so `withdrawal.confirmed` or `withdrawal.failed` follows, with an `id` of its own. |

```json
{
  "id": "evt_7N9V8B3M6YC01KE4ZJ0X5R4T2Q",
  "type": "deposit.credited",
  "created_at": "2026-11-27T12:20:00.123Z",
  "data": {
    "customer_id": "01a22486-e85e-78ea-bf5f-3e22ded88d28",
    "external_ref": "user_8841",
    "asset": "USDC",
    "asset_contract": "CCW67TSZ...",
    "amount": "250000000",
    "muxed_id": "1482334917205",
    "from": "GA5ZSEJY...",
    "tx_hash": "ab12...",
    "ledger": 5912345,
    "event_id": "0025393328...-0000000001"
  }
}
```

**Answer** with any 2xx within 10 seconds. Anything else is retried with exponential backoff,
from seconds up to an hour apart, for 24 hours. After that the event is marked failed and can
be sent again from the dashboard or the API.

**Deduplicate** on `id`. Delivery is at least once. What can only happen once (a deposit, a payout) has the
same `id` even if the database was restored from a backup and reports it again. (If the business itself had
to be created again, that is so if it was created with the ID that it had.)

**Do not rely on order.** Use `ledger` and the API if order matters.

**Verify** every request. `X-MuxLedger-Signature` is `t=<unix seconds>,v1=<hex>`, where `v1`
is HMAC-SHA256 over `<t>.<raw body>`. The key is the part of the webhook secret after `whsec_`,
base64url-decoded to 32 bytes. Reject a timestamp more than five minutes off. While a secret
is being rotated there are two `v1` values, and either is good. With the client:

```ts
import { verifyWebhook } from '@muxledger/sdk';

const event = await verifyWebhook({
  body: rawBody, // the bytes that were sent, not a re-serialised object
  signature: request.headers['x-muxledger-signature'],
  secret: process.env.MUXLEDGER_WEBHOOK_SECRET,
});
```

Webhooks are only sent over https unless `WEBHOOK_ALLOW_HTTP=true`, never follow redirects,
and never reach link-local addresses or the metadata services of clouds. With
`WEBHOOK_ALLOW_PRIVATE_NETWORKS=false` they do not reach the server itself or private networks either.
