---
name: muxledger
description: Build and review code that uses MuxLedger through @muxledger/sdk or its REST API. With MuxLedger the customers of an app hold their own Stellar accounts (a passkey smart account, or their own wallet) that only they can move money out of; the app's server asks for accounts and payments, the customer approves each one on MuxLedger's signing page, and webhooks say what arrived and how payments ended. Use when adding customer accounts, deposits, balances, payments, network fees or MuxLedger webhooks to a backend, when reviewing such code, or when someone asks how MuxLedger works. Also covers the retired pooled accounts (W... addresses, transfers, payouts) of businesses made before December 2026.
license: MIT
compatibility: Running code needs a MuxLedger API (its URL and an API key) with a signing page. The SDK runs on Node 22 or later, Deno, Bun and edge runtimes.
metadata:
  sdk: "@muxledger/sdk@0.1.0-beta.3"
  docs: "https://bitbucket.org/crackedstudios/muxledger/src/main/docs/README.md"
---

# MuxLedger

MuxLedger lets the customers of an app hold their money themselves, on Stellar:

- Each customer makes **an account of their own** on MuxLedger's signing page: a smart account (`C...`) that only their
  **passkeys** sign for, or their own **wallet** account (`G...`). Nobody else can move what is in it: not the app, not
  MuxLedger, not whoever pays the fees.
- Anybody can pay into it. MuxLedger sends `deposit.received`, and reads balances from the network.
- To move money out, the app's **server asks for a payment**; the customer sees it on the signing page and approves or
  declines it. The app hears `payment.confirmed`, `payment.declined` or `payment.failed`.
- Network fees: the business's **fee account** pays them, or its customers pay their own (`mux.feeAccount.setPaidBy`).

**Status: beta, on Testnet, not audited.** Build against Testnet. Do not move real money with it unless the user says
that their deployment is meant for it.

The app's **server** holds the API key and calls the API. The customer only ever visits the signing page, through a
link that the server got from the API and sent to them.

## Rules that keep money right

Follow these in all code you write, and check for them in code you review.

1. **Amounts are integers in the smallest unit**, as `bigint` or strings of digits; the API returns strings. Stellar
   assets have 7 decimals: `250_000_000n` is 25 USDC. Never use JavaScript numbers, floats, or `parseFloat` for money.
2. **Every call that changes something gets an idempotency key derived from the app's own data**:
   `account-${user.id}`, `payment-${order.id}`. Never `Date.now()` or random keys: a retry after a crash must send the
   same key.
3. **A link is in the answer to the call that made it, and nowhere else.** `set_up.url` and `payment.url` are `null`
   when the same key is repeated. Send the link to that customer only, at once, as you would a sign-in link: whoever
   has a set-up link decides who controls the account. Never log links or put them in URLs of your own. A link that
   expired gets a new one (`accounts.setUpLink`), not a new account.
4. **A payment is done when `payment.confirmed` says so**, not when the customer comes back from the signing page.
   `waiting` and `submitted` are not done; `declined`, `cancelled`, `expired` and `failed` moved nothing.
5. **Verify every webhook on the raw body** with `verifyWebhook`. Never parse JSON first. Deduplicate on `event.id`
   (delivery is at least once), answer 2xx within 10 seconds, and do not rely on order.
6. **Do not keep balances in the app's database.** Read `mux.accounts.balances(id)` when showing them: the network is
   the truth, and the customer can move their money without the app.
7. **`MuxLedgerConnectionError` means the outcome is unknown:** repeat the same call later with the same key.
   `MuxLedgerError` means the API refused and nothing happened: branch on `error.code`, never on the message.
8. **Secrets stay on the server.** API key and webhook secret come from environment variables, never from client code,
   logs or the repository.
9. **Tell the customer what they will be asked**, in the app, before sending them to approve a payment: the signing page
   shows exactly the asset, amount and destination that the server asked for.

## Setup

```sh
npm install @muxledger/sdk@beta
```

```ts
import { MuxLedger } from '@muxledger/sdk';

export const mux = new MuxLedger({
  baseUrl: process.env.MUXLEDGER_URL!, // https://...
  apiKey: process.env.MUXLEDGER_API_KEY!, // mxl_..., scopes read and write
});
```

The SDK retries network failures, timeouts, 429 and 5xx (3 times by default) with the same key, and never follows
redirects.

## Common tasks

**A customer signs up:** ask for their account, keep its ID, and send them the link.

```ts
const { account, set_up } = await mux.accounts.create(
  { external_ref: user.id, return_url: 'https://app.example/welcome' }, // the app's own opaque ID
  { idempotencyKey: `account-${user.id}` },
);
await db.users.update(user.id, { muxAccountId: account.account_id });
if (set_up.url) await sendToCustomer(user, set_up.url); // null on a repeated call: it was sent then
```

`account.status` is `waiting_for_customer` until they made it, then `ready`, with `kind` (`passkey` or `wallet`) and
`address`. A new link, when the first one expired (7 days by default):
`mux.accounts.setUpLink(accountId, {}, { idempotencyKey })`, with a key of its own for each new link.

**Show how to pay in:** once `ready`, show `account.deposit_address` (text and QR code): the customer's account with
their number at the business, `W...` for a passkey account, `M...` for a wallet. What is paid there arrives in their
own account, and `deposit.received` carries the number (`to_muxed_id`). `account.address` (`C...` or `G...`) is the
account itself, and takes payments too.

**Show balance and history:**

```ts
const balances = await mux.accounts.balances(accountId); // { asset, decimals, balance, trustline }[]
const { data: deposits, next_cursor } = await mux.accounts.deposits(accountId, { limit: 20 });
```

`trustline: false`: a wallet account that cannot hold that asset yet. Format amounts with `BigInt` and `decimals`.

**Ask for a payment:**

```ts
const payment = await mux.payments.create(
  accountId,
  { asset: 'USDC', amount: 25_000_000n, destination, return_url: 'https://app.example/orders/9920' },
  { idempotencyKey: `payment-${order.id}` },
);
if (payment.url) await sendToCustomer(user, payment.url); // valid for an hour by default
// Then the webhooks payment.confirmed / payment.declined / payment.failed, or:
const done = await mux.payments.waitFor(payment.payment_id);
```

`mux.payments.cancel(id, { idempotencyKey })` calls off a payment that still waits; what the customer already did
stands.

**A backup device** for a passkey account: `mux.accounts.deviceLink(accountId, {}, { idempotencyKey })`, and send the
link. The signing page also offers one right after the account is made.

**Who pays the network fees:** `mux.feeAccount.get()` (address, balance in stroops, `paid_by`) and
`mux.feeAccount.setPaidBy('customer' | 'business', { idempotencyKey })`. Making an account and adding a device are
always the business's.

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
    case 'account.ready': // event.data.account: id, external_ref, kind, address, deposit_address
    case 'deposit.received': // event.data.deposit: account_id, asset, amount, from, tx_hash
    case 'payment.confirmed': // event.data.payment: id, account_id, amount, tx_hash
    case 'payment.declined':
    case 'payment.failed': // event.data.payment.error
      await notifyUser(event);
      break;
    case 'fees.low': // the fee account needs XLM
      await alertStaff(event);
      break;
  }
  await markHandled(event.id);
  return new Response('ok');
}
```

In Express use `express.raw({ type: 'application/json' })` on that route, and `req.body.toString('utf8')` as the body.

## Reviewing MuxLedger code

Check, in this order:

- Money as `bigint` or strings end to end, including database columns (numeric or text, never float).
- An idempotency key from the app's data on every `create`, link, `cancel` and `setPaidBy`.
- Links: sent only to the customer they are for, never logged, stored or put into the app's own URLs; a repeated call
  that answers `url: null` is handled.
- Payments treated as done only on `payment.confirmed`; the return from the signing page is not proof.
- Webhook handler: raw body, `verifyWebhook`, dedup on `event.id`, fast 2xx, slow work queued.
- Balances read from MuxLedger, not computed in the app.
- Somebody is alerted on `fees.low`, if the business pays the fees.
- Errors: `MuxLedgerError` handled by `code` (`fees_unpaid`, `request_closed`, `not_set_up`, ...);
  `MuxLedgerConnectionError` retried later with the same key.

## Pooled accounts (retired)

A business made before December 2026 may have a **pooled account**: one smart account of the business holding all its
customers' money, a `W...` deposit address per customer (`mux.customers`), transfers inside the books
(`mux.transfers`), payouts signed by MuxLedger within on-chain limits (`mux.withdrawals`, key scope `withdraw`),
suspense and reconciliation. It works as it did. A business without one gets `409 no_pooled_account` from those calls,
and cannot have a key with `withdraw`. Do not start new code on them; for code that uses them, read
[references/customers.md](references/customers.md), [deposits](references/deposits.md),
[transfers](references/transfers.md), [payouts](references/payouts.md) and the
[quickstart](references/quickstart.md). Their rules: a payout to a `W...` address of the same pool is refused
(`use_internal_transfer`), `muxed_id` is a string, payouts carry no memo, and a payout that `failed` needs a new key.

## References

Open the file that matches the task; each is a page of the MuxLedger docs.

| File                                                                 | When                                                             |
| -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [references/self-custody.md](references/self-custody.md)             | Accounts customers hold, payments they approve, fees: start here |
| [references/webhooks.md](references/webhooks.md)                     | Setup, verification (with and without the SDK), retries          |
| [references/errors-and-retries.md](references/errors-and-retries.md) | Idempotency rules, retries, error codes                          |
| [references/going-live.md](references/going-live.md)                 | The checklist before real money                                  |
| [references/sdk.md](references/sdk.md)                               | Every SDK method and type                                        |
| [references/api.md](references/api.md)                               | REST endpoints, scopes, errors, webhook payloads                 |
| [references/security.md](references/security.md)                     | Who holds which key, what is left before Mainnet                 |
| [references/quickstart.md](references/quickstart.md)                 | Pooled accounts: a first deposit, transfer and payout            |
| [references/customers.md](references/customers.md)                   | Pooled accounts: customers, balances, history, disabling         |
| [references/deposits.md](references/deposits.md)                     | Pooled accounts: deposit addresses, pay page, suspense           |
| [references/transfers.md](references/transfers.md)                   | Pooled accounts: transfers, and fees the business collects       |
| [references/payouts.md](references/payouts.md)                       | Pooled accounts: payout statuses, failures, limits, pause        |
| [references/wallets.md](references/wallets.md)                       | Pooled accounts: which wallets can pay a `W...` address          |
| [references/architecture.md](references/architecture.md)             | Pooled accounts: how they work inside                            |

Running MuxLedger itself (servers, keys, the command line) is in the
[self-hosting docs](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/self-hosting.md).
