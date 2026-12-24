<!-- Copied from docs/sdk.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# TypeScript SDK

[`@muxledger/sdk`](https://www.npmjs.com/package/@muxledger/sdk) is the typed client for the [REST API](api.md). It has
no dependencies and needs nothing but web standards (`fetch`, WebCrypto): Node 22 or later, Deno, Bun, and edge
runtimes. Keep it on your server: the API key can move money.

```sh
npm install @muxledger/sdk@beta
```

The source is in [`packages/sdk-js`](https://github.com/Onasachi/Muxledger/blob/main/packages/sdk-js/README.md); changes are listed in its
[changelog](https://github.com/Onasachi/Muxledger/blob/main/packages/sdk-js/CHANGELOG.md).

## The client

```ts
import { MuxLedger } from '@muxledger/sdk';

const mux = new MuxLedger({
  baseUrl: 'https://muxledger.example.com',
  apiKey: process.env.MUXLEDGER_API_KEY!,
});
```

| Option       | Default        | Meaning                                                                |
| ------------ | -------------- | ---------------------------------------------------------------------- |
| `baseUrl`    | (required)     | The API, beginning with `https://` (or `http://` on a private network) |
| `apiKey`     | (required)     | `mxl_...`                                                              |
| `timeoutMs`  | `15000`        | Per try                                                                |
| `maxRetries` | `3`            | Extra tries after a network failure, a timeout, 429 or 5xx             |
| `fetch`      | global `fetch` | Your own, for tests or proxies                                         |

Every method that changes something takes `{ idempotencyKey }` as its last argument; see
[Errors and retries](errors-and-retries.md). Amounts go in as `bigint` or strings of digits, and come out as
strings. Lists take `{ limit, cursor }` (1 to 200, default 50) and return `{ data, next_cursor }`.

## Accounts that customers hold

Each of your customers makes an account that only they control, and approves every payment out of it on
the signing page ([self-custody.md](self-custody.md)). The link to send them to is in the answer to the call
that made it, and nowhere else.

| Method                                                                                                                                                 | Returns                         |                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------ |
| `accounts.create({ external_ref, return_url?, expires_in? }, options?)`                                                                                | `CreatedAccount`                | The account, which waits for them, and `set_up.url`                                  |
| `accounts.get(id)`                                                                                                                                     | `Account`                       | `status`: `waiting_for_customer`, then `ready`; `kind`, `address`, `deposit_address` |
| `accounts.list({ external_ref?, kind?, limit?, cursor? })`                                                                                             | `Page<Account>`                 | `kind`: `passkey`, `wallet` or `none`                                                |
| `accounts.balances(id)`                                                                                                                                | `AccountBalance[]`              | What it holds, read from the network now                                             |
| `accounts.deposits(id, { limit?, cursor? })`                                                                                                           | `Page<AccountDeposit>`          | What arrived, newest first                                                           |
| `accounts.setUpLink(id, { return_url?, expires_in? }, options?)`                                                                                       | `Link`                          | A new link to make it, when the first one expired                                    |
| `accounts.deviceLink(id, { return_url?, expires_in? }, options?)`                                                                                      | `Link`                          | A link to add a backup device to a passkey account                                   |
| `payments.create(accountId, { asset, amount, destination, return_url?, expires_in? }, options?)`                                                       | `Payment`                       | Waits for the customer to approve it at `url`                                        |
| `payments.get(id)` / `payments.list({ account_id?, limit?, cursor? })`                                                                                 | `Payment` / `Page<Payment>`     |                                                                                      |
| `payments.cancel(id, options?)`                                                                                                                        | `Payment`                       | Calls off one that still waits                                                       |
| `payments.waitFor(id, { timeoutMs?, pollMs? })`                                                                                                        | `Payment`                       | Until it is neither `waiting` nor `submitted`                                        |
| `allowances.create(accountId, { asset, amount, per_period?, period_seconds, destination, spender, valid_until?, return_url?, expires_in? }, options?)` | `Allowance`                     | Waits for the customer to allow it at `url`. Passkey accounts only                   |
| `allowances.get(id)` / `allowances.list(accountId, { limit?, cursor? })`                                                                               | `Allowance` / `Page<Allowance>` | `status`: `waiting`, `submitted`, then `active` with `rule_id`, then `ended`         |
| `allowances.endLink(id, { return_url?, expires_in? }, options?)`                                                                                       | `EndLink`                       | A link for the customer to end one that is active                                    |
| `feeAccount.get()`                                                                                                                                     | `FeeAccount`                    | Where the network fees come from, and who pays them                                  |
| `feeAccount.setPaidBy('business' \| 'customer', options?)`                                                                                             | `{ paid_by }`                   | Who pays the network fees of payments                                                |

```ts
const { account, set_up } = await mux.accounts.create({
  external_ref: user.id,
  return_url: 'https://your-app.example/welcome',
});
// Send them to set_up.url. Once they made it: the account.ready webhook, with account.address.
const payment = await mux.payments.create(account.account_id, {
  asset: 'USDC',
  amount: '12500000',
  destination: shop,
});
// Send them to payment.url: they approve or decline it. Then payment.confirmed, or another ending.
```

An allowance lets your own key take payments without asking each time, up to a limit, to one address, until the
customer ends it ([Allowances](self-custody.md#allowances)). Once it is `active`, sign each payment with your key
under its `rule_id`, with `allowanceTransfer` from `@muxledger/stellar`, and send it.

## Customers

| Method                                                                | Returns          |                                                                                           |
| --------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `customers.create({ external_ref }, options?)`                        | `Customer`       | A customer and their `W...` address                                                       |
| `customers.get(id)`                                                   | `Customer`       |                                                                                           |
| `customers.list({ external_ref?, match?, search?, limit?, cursor? })` | `Page<Customer>` | `match`: exactly a reference, address, muxed ID or ID; `search`: also part of a reference |
| `customers.update(id, { status }, options?)`                          | `Customer`       | `'active'` or `'disabled'`                                                                |
| `customers.balances(id)`                                              | `Balance[]`      | One per accepted asset                                                                    |
| `customers.entries(id, { asset?, limit?, cursor? })`                  | `Page<Entry>`    | History, newest first                                                                     |

## Transfers

| Method                                                                                   | Returns    |
| ---------------------------------------------------------------------------------------- | ---------- |
| `transfers.create({ from_customer_id, to_customer_id, asset, amount, memo? }, options?)` | `Transfer` |
| `transfers.get(id)`                                                                      | `Transfer` |

`from_customer_id` can be `'fees'`, to move fees you collected.

## Payouts

| Method                                                                            | Returns            |                                                                 |
| --------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------- |
| `withdrawals.create({ customer_id, asset, amount, destination, fee? }, options?)` | `Withdrawal`       | Answers at once, `pending`                                      |
| `withdrawals.get(id)`                                                             | `Withdrawal`       |                                                                 |
| `withdrawals.list({ status?, customer_id?, limit?, cursor? })`                    | `Page<Withdrawal>` |                                                                 |
| `withdrawals.waitFor(id, { timeoutMs?, pollMs? })`                                | `Withdrawal`       | Until `confirmed` or `failed`; 10 minutes, every 2 s by default |
| `withdrawals.pause({ reason }, options?)`                                         | `PauseState`       | Stops all payouts                                               |
| `withdrawals.resume({ since }, options?)`                                         | `PauseState`       | `since` as `status()` says it                                   |

## Suspense, assets, checks

| Method                                              | Returns                  |                                                    |
| --------------------------------------------------- | ------------------------ | -------------------------------------------------- |
| `suspense.list({ status?, limit?, cursor? })`       | `Page<SuspenseItem>`     | `'open'` (default) or `'assigned'`                 |
| `suspense.assign(id, { customer_id }, options?)`    | `SuspenseItem`           | Once per deposit                                   |
| `assets.list()`                                     | `AssetInfo[]`            | Accepted assets, and what the books hold           |
| `assets.unlisted()`                                 | `UnlistedToken[]`        | Other tokens somebody sent to the pool             |
| `assets.ignored({ limit?, tx_hash?, token? })`      | `IgnoredEvent[]`         | The latest payments in them                        |
| `reconciliation.latest()`                           | `Reconciliation`         | Do books and chain agree, per asset                |
| `reconciliation.history({ limit?, only? })`         | `ReconciliationResult[]` | `only: 'mismatch'`                                 |
| `reconciliation.run(options?)`                      | `{ requested }`          | Ask for a comparison now                           |
| `webhooks.deliveries({ status?, limit?, cursor? })` | `Page<Delivery>`         | `'pending'`, `'delivered'` or `'failed'`           |
| `webhooks.redeliver(eventId, options?)`             | `{ queued }`             | Send it again                                      |
| `status()`                                          | `Status`                 | Business, network, ingestion lag, pause, open work |

### Every page of a list

```ts
const failed = mux.all((p) => mux.withdrawals.list(p), { status: 'failed' });
for await (const withdrawal of failed) {
  // ...
}
```

## Webhooks

```ts
import { verifyWebhook, WebhookVerificationError, type WebhookEvent } from '@muxledger/sdk';

const event: WebhookEvent = await verifyWebhook({
  body: rawBody, // exactly as received
  signature: request.headers.get('x-muxledger-signature'),
  secret: process.env.MUXLEDGER_WEBHOOK_SECRET!, // whsec_...
  toleranceSeconds: 300, // the default
});
```

It throws `WebhookVerificationError` unless the signature is right and the timestamp is within the tolerance.
`WebhookEvent` is a union by `type`, so `event.data` is typed in each `case`. See [Webhooks](webhooks.md).

## Errors

| Class                      | When                                                                          |
| -------------------------- | ----------------------------------------------------------------------------- |
| `MuxLedgerError`           | The API refused. `status`, `code` (stable), `message`, `details`, `requestId` |
| `MuxLedgerConnectionError` | No answer after the retries. The outcome is unknown: repeat with the same key |
| `WebhookVerificationError` | A webhook that is not authentic, or too old                                   |

## Types

All types are exported. The ones you will meet most:

| Type           | Fields                                                                                                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Customer`     | `customer_id`, `external_ref`, `address_w`, `muxed_id`, `status`, `created_at`                                                                                                |
| `Balance`      | `asset`, `asset_contract`, `issuer`, `decimals`, `balance`, `held`, `available`                                                                                               |
| `Entry`        | `entry_id`, `txn_id`, `asset`, `amount` (signed), `balance_after`, `reason`, `ref_type`, `ref_id`, `ledger`, `created_at`                                                     |
| `Transfer`     | `transfer_id`, `from_customer_id`, `to_customer_id`, `asset`, `amount`, `memo`, `created_at`                                                                                  |
| `Withdrawal`   | `withdrawal_id`, `customer_id`, `external_ref`, `asset`, `asset_contract`, `amount`, `fee`, `destination`, `status`, `tx_hash`, `ledger`, `error`, `created_at`, `updated_at` |
| `SuspenseItem` | `suspense_id`, `asset`, `amount`, `reason`, `from`, `muxed_id`, `tx_hash`, `ledger`, `closed_at`, `customer_id`, `resolved_at`                                                |
| `Status`       | `tenant`, `network_passphrase`, `withdrawals`, `ingestion`, `open`                                                                                                            |

`muxed_id` and every amount are strings: they can be larger than a JavaScript number holds exactly.
