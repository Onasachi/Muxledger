---
name: muxledger
description: Build and review code that uses MuxLedger through @muxledger/sdk or its REST API. MuxLedger gives every customer of an app their own Stellar deposit address (a W... muxed contract address, Protocol 30) on one smart account, keeps the books, and pays out within on-chain limits. Use when adding deposits, balances, transfers between customers, payouts (withdrawals) or MuxLedger webhooks to a backend, when reviewing such code, or when someone asks how MuxLedger or W addresses work.
license: MIT
compatibility: Running code needs a MuxLedger API (its URL and an API key). The SDK runs on Node 22 or later, Deno, Bun and edge runtimes.
metadata:
  sdk: "@muxledger/sdk@0.1.0-beta.1"
  docs: "https://bitbucket.org/crackedstudios/muxledger/src/main/docs/README.md"
---

# MuxLedger

MuxLedger is the back end that holds Stellar assets (USDC, XLM, ...) for the customers of an app:

- The business has one smart account, the **pooled account** (`C...`). Every customer gets a **`W...` address**: the pool plus
  the customer's number. Whatever is sent there lands in the pooled account, and the token event carries the number. No memo.
- MuxLedger reads each event once, credits the customer, and sends the webhook `deposit.credited`.
- Customers pay each other inside the books (**transfers**): instantly, for free, off-chain.
- **Payouts** (withdrawals) go to any `G`, `M`, `C` or `W` address, signed only after books and chain agree, within
  limits the chain enforces.

**Status: beta, on Testnet, not audited.** Build against Testnet. Do not move real money with it unless the user says
that their deployment is meant for it.

The customer never talks to MuxLedger. The app's **server** holds the API key and calls the API.

## Rules that keep money right

Follow these in all code you write, and check for them in code you review.

1. **Amounts are integers in the smallest unit**, as `bigint` or strings of digits; the API returns strings. Stellar
   assets have 7 decimals: `250_000_000n` is 25 USDC. Never use JavaScript numbers, floats, or `parseFloat` for money.
2. **Every call that changes something gets an idempotency key derived from the app's own data**:
   `signup-${user.id}`, `order-${order.id}`, `payout-${request.id}`. Never `Date.now()` or random keys for money
   movements: a retry after a crash must send the same key. A payout that has `failed` needs a **new** key to try again.
3. **Verify every webhook on the raw body** with `verifyWebhook`. Never parse JSON first. Deduplicate on `event.id`
   (delivery is at least once), answer 2xx within 10 seconds, and do not rely on order.
4. **Do not keep balances in the app's database.** Read `mux.customers.balances(id)` when showing them.
5. **Never pay a customer another way while their payout is `pending` or `submitted`.** It answers `pending` at once; it
   ends as `confirmed` or `failed` (then the money is back in the balance).
6. **`MuxLedgerConnectionError` means the outcome is unknown:** repeat the same call later with the same key.
   `MuxLedgerError` means the API refused and nothing happened: branch on `error.code`, never on the message.
7. **Secrets stay on the server.** API key and webhook secret come from environment variables, never from client code,
   logs or the repository. Only the server that makes payouts gets the `withdraw` scope, and it checks the customer (password,
   second factor) before calling `withdrawals.create`.
8. **A payout to a `W...` address of the same pool is refused** (`use_internal_transfer`): look the customer up and
   make a transfer.
9. **`muxed_id` and every amount are strings.** Never `Number(...)` them.
10. **Payouts carry no memo.** For an exchange, the customer must give the exchange's `M...` address.

## Setup

```sh
npm install @muxledger/sdk@beta
```

```ts
import { MuxLedger } from '@muxledger/sdk';

export const mux = new MuxLedger({
  baseUrl: process.env.MUXLEDGER_URL!, // https://...
  apiKey: process.env.MUXLEDGER_API_KEY!, // mxl_..., scopes read, write, withdraw
});
```

The SDK retries network failures, timeouts, 429 and 5xx (3 times by default) with the same key, and never follows
redirects.

## Common tasks

**A customer signs up:** create a customer and store their ID and address.

```ts
const customer = await mux.customers.create(
  { external_ref: user.id }, // the app's own opaque ID: no names or e-mail addresses
  { idempotencyKey: `signup-${user.id}` },
);
await db.users.update(user.id, {
  muxCustomerId: customer.customer_id,
  depositAddress: customer.address_w,
});
```

**Show how to deposit:** show `address_w` (text and QR code), with its last characters in bold, and the accepted assets
from `mux.assets.list()`. Wallets: Varial (formerly Freighter) 5.52.0 or later can send to `W...`; exchanges usually
cannot.

**Show balance and history:**

```ts
const balances = await mux.customers.balances(customerId); // { asset, decimals, balance, held, available }[]
const { data: entries, next_cursor } = await mux.customers.entries(customerId, { limit: 20 });
```

`available` is what can be spent; `held` is reserved for payouts under way. Format with `BigInt` and `decimals`.

**One customer pays another:**

```ts
await mux.transfers.create(
  { from_customer_id: from, to_customer_id: to, asset: 'USDC', amount: 5_000_000n, memo: order.id },
  { idempotencyKey: `order-${order.id}` },
);
```

**A customer withdraws:**

```ts
await verifyUser(user); // the app's own checks, before anything else
const payout = await mux.withdrawals.create(
  { customer_id: user.customerId, asset: 'USDC', amount, destination }, // destination: G, M, C or W
  { idempotencyKey: `payout-${request.id}` },
);
// Then follow it: the webhooks withdrawal.confirmed / withdrawal.failed, or
const done = await mux.withdrawals.waitFor(payout.withdrawal_id);
```

An optional `fee` (same asset, on top of `amount`) is kept by the business, only if the payout succeeds.

**Receive webhooks** (`X-MuxLedger-Signature`, secret `whsec_...`):

```ts
import { verifyWebhook, type WebhookEvent, WebhookVerificationError } from '@muxledger/sdk';

export async function POST(request: Request) {
  let event: WebhookEvent;
  try {
    event = await verifyWebhook({
      body: await request.text(), // raw body
      signature: request.headers.get('x-muxledger-signature'),
      secret: process.env.MUXLEDGER_WEBHOOK_SECRET!,
    });
  } catch (error) {
    if (error instanceof WebhookVerificationError) return new Response('invalid', { status: 400 });
    throw error;
  }
  if (await alreadyHandled(event.id)) return new Response('ok');
  switch (event.type) {
    case 'deposit.credited': // event.data: customer_id, external_ref, asset, amount, tx_hash, ...
    case 'withdrawal.confirmed': // event.data.tx_hash
    case 'withdrawal.failed': // event.data.error.code
      await notifyUser(event);
      break;
    default: // deposit.suspense, reconciliation.mismatch, outflow.unexpected, event.voided
      await alertStaff(event);
  }
  await markHandled(event.id);
  return new Response('ok');
}
```

In Express use `express.raw({ type: 'application/json' })` on that route, and `req.body.toString('utf8')` as the body.

**A deposit without an owner** (sent to the `C...` address, an unknown ID, a disabled customer) waits in suspense.
After the customer has proven it was theirs:

```ts
await mux.suspense.assign(
  suspenseId,
  { customer_id: customerId },
  { idempotencyKey: `claim-${suspenseId}` },
);
```

**Stop all payouts:** `mux.withdrawals.pause({ reason })`. To resume, pass the `since` of that pause, so that a newer
pause is not undone: `mux.withdrawals.resume({ since: (await mux.status()).withdrawals.since! })`.

## Reviewing MuxLedger code

Check, in this order:

- Money as `bigint` or strings end to end, including database columns (numeric or text, never float).
- An idempotency key from the app's data on every `create`, `update`, `assign`, `pause` and `resume`.
- The withdraw route authenticates and authorizes the customer, and the `withdraw`-scoped key is on that server only.
- Webhook handler: raw body, `verifyWebhook`, dedup on `event.id`, fast 2xx, slow work queued.
- No local balance arithmetic as the source of truth; no second payout path while one is under way.
- `failed` payouts show `error.code` / `error.message` to the customer and read the balance again.
- Somebody is alerted on `deposit.suspense`, `reconciliation.mismatch`, `outflow.unexpected`, `event.voided`.
- Errors: `MuxLedgerError` handled by `code`; `MuxLedgerConnectionError` retried later with the same key.

## References

Open the file that matches the task; each is a page of the MuxLedger docs.

| File                                                                 | When                                                        |
| -------------------------------------------------------------------- | ----------------------------------------------------------- |
| [references/quickstart.md](references/quickstart.md)                 | A first deposit, transfer and payout on Testnet             |
| [references/self-custody.md](references/self-custody.md)             | Accounts that only customers control; payments they approve |
| [references/customers.md](references/customers.md)                   | Customers, finding them, balances, history, disabling       |
| [references/deposits.md](references/deposits.md)                     | Deposit addresses, pay page, suspense, unlisted tokens      |
| [references/transfers.md](references/transfers.md)                   | Transfers, and fees the business collects                   |
| [references/payouts.md](references/payouts.md)                       | Payout statuses, failure codes, destinations, limits, pause |
| [references/webhooks.md](references/webhooks.md)                     | Setup, verification (with and without the SDK), retries     |
| [references/errors-and-retries.md](references/errors-and-retries.md) | Idempotency rules, retries, error codes                     |
| [references/going-live.md](references/going-live.md)                 | The checklist before real money                             |
| [references/sdk.md](references/sdk.md)                               | Every SDK method and type                                   |
| [references/api.md](references/api.md)                               | REST endpoints, scopes, errors, webhook payloads            |
| [references/wallets.md](references/wallets.md)                       | Which wallets can pay a `W...` address                      |
| [references/architecture.md](references/architecture.md)             | How it works inside, and why a payout is not made twice     |
| [references/security.md](references/security.md)                     | Who holds which key, limits, what is left before Mainnet    |

Running MuxLedger itself (servers, keys, the command line) is in the
[self-hosting docs](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/self-hosting.md).
