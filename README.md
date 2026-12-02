# MuxLedger

![MuxLedger](brand/logo/lockup-horizontal-small.png)

**One account. Every customer accounted for.**

**Give every customer of a business their own Stellar deposit address, know whose money is whose, and pay it out
safely.** MuxLedger is the back end that a business runs (or has run for it) to hold USDC, XLM and other Stellar
assets for its customers: it hands out addresses, watches the chain, keeps the books, pays out, and checks all the
time that the books and the chain agree.

> **Not audited, and not run on Mainnet yet.** It runs on Testnet. See [what was tested](docs/testing.md) and
> [what is left before Mainnet](docs/security.md#before-mainnet).

## Contents

1. [In two minutes](#in-two-minutes)
2. [Who is who](#who-is-who)
3. [Words](#words)
4. [The whole picture](#the-whole-picture)
5. [Flow A: a business gets started](#flow-a-a-business-gets-started)
6. [Flow B: the business builds it into its app](#flow-b-the-business-builds-it-into-its-app)
7. [Flow C: what a customer of the business does](#flow-c-what-a-customer-of-the-business-does)
8. [Getting money out of a `W...` address](#getting-money-out-of-a-w-address)
9. [Flow D: the staff of the business](#flow-d-the-staff-of-the-business)
10. [Flow E: the owners of the business](#flow-e-the-owners-of-the-business)
11. [What happens inside](#what-happens-inside)
12. [When something goes wrong](#when-something-goes-wrong)
13. [Who pays what](#who-pays-what)
14. [Who has to trust whom](#who-has-to-trust-whom)
15. [Reference: API, webhooks, commands](#reference)
16. [Try it on your machine](#try-it-on-your-machine)
17. [More documentation](#more-documentation)

## In two minutes

A business wants its customers to hold money in its app: an exchange, a wallet, a shop, a game, a payroll or
remittance service. On Stellar it could give each customer an account of their own, which is costly and scatters the
money, or give all of them one account and a memo, which people forget.

MuxLedger does it differently:

- The business has **one smart account** on Stellar (`C...`), the _pool_. All customers' money is in there.
- Every customer gets **an address of their own** (`W...`). It is the pool's address with the customer's number in
  it. Whatever is sent there arrives in the pool, and the network reports the number along with it. No memo.
- MuxLedger reads that, and **credits the right customer** in its books, a second or two after the network has
  accepted the payment.
- Customers **pay each other** inside the books: instantly, for free.
- When a customer wants their money, the business asks MuxLedger to **pay out** to any Stellar address. That takes
  some seconds. Limits on the chain say how much can leave at most, even if the server is stolen.
- All the time, the books are **compared with the chain**. If they differ, payouts stop until a human has looked.

## Who is who

|                     | Who                                                                              | Has                                                                                               | Does                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Customer**        | Someone who uses the app                                                         | A login at the business, and a `W...` address. Nothing from MuxLedger: no account, no key, no app | Deposits, pays others, asks for payouts, all in the business's app                                      |
| **Business**        | The company whose app it is                                                      | An API key and the webhook secret, on its own server                                              | Calls the API, shows balances, decides who may withdraw                                                 |
| **Staff**           | People of the business                                                           | An API key, to sign in to the dashboard                                                           | Look things up, assign deposits without an owner, stop payouts                                          |
| **Owners** (admins) | The people who own the pool, for instance 3 of them, any 2 of whom have to agree | Admin keys, offline. They are never on a server                                                   | Set limits, change keys, move any amount, in an emergency                                               |
| **Guardians**       | Somebody on call                                                                 | A key that can do one thing                                                                       | Freeze the pool                                                                                         |
| **Operator**        | Whoever runs the MuxLedger server: the business itself, or somebody for it       | The server, and the _operator key_, in a KMS or Vault                                             | Keeps it running. The operator key can pay out, within limits that the chain enforces, and nothing else |

## Words

| Word               | Meaning                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| **Pool**           | The smart account (`C...`) that holds everybody's money                                               |
| **`W...` address** | A customer's deposit address: the pool plus the customer's number. It is not a wallet, and has no key |
| **Ledger, books**  | The database that says how much of the pool belongs to whom                                           |
| **Tenant**         | A business inside a MuxLedger deployment. One deployment can have several                             |
| **Available**      | What a customer can spend: the balance without what is **held** for payouts that are under way        |
| **Suspense**       | Money that arrived and belongs to nobody yet, for instance because it was sent to the `C...` address  |
| **Reconciliation** | Comparing books and chain                                                                             |
| **Smallest unit**  | Amounts are whole numbers. Stellar assets have 7 decimals: `"250000000"` is 25 USDC                   |

## The whole picture

```
 Customer                Business                         MuxLedger                       Stellar
 --------                --------                         ---------                       -------
 signs up  ------------> creates a customer  --- API ---> gives a W... address
 sees W... <------------ shows it

 pays W... from a wallet --------------------------------------------------------------> pool receives
                                                           sees the event  <------------  event with the number
                         "deposit.credited" <-- webhook -- credits the customer
 sees the money <------- shows the balance

 pays a friend --------> transfer  ------------- API ----> moves it in the books          (nothing happens here)

 "withdraw" -----------> checks who it is
                         asks for a payout  ---- API ----> holds the amount
                                                           checks that books = chain
                                                           signs, and sends  ----------> pool pays
                                                           sees the event  <------------  event
                         "withdrawal.confirmed" <-webhook- takes it off the books
 has the money in their own wallet <----------------------------------------------------- arrives
```

## Flow A: a business gets started

Once, by whoever runs the server together with the owners. Every step in detail: [Self-hosting](docs/self-hosting.md).
(`muxledger` is the command line, which runs on the server: `docker compose ... run --rm cli`.)

Or, where the server offers it, a developer signs in to the dashboard with a Stellar wallet and makes a business
without anybody's help, with an account that their wallet owns: [Your own business](docs/guides/your-own-business.md).
On Testnet, for now.

1. **A server.** Docker on one machine is enough to begin with: [On one server](docs/vps.md).
2. **The operator key** is made in a KMS or Vault. (On Testnet it may be in an environment variable.)
3. **The pool** is put on the chain, with the owners' keys, the guardians, and the limits:

   ```sh
   muxledger account deploy --admin GADMIN1... --admin GADMIN2... --admin GADMIN3... --threshold 2 \
     --operator GOPERATOR... --guardian GONCALL... \
     --payout USDC:GISSUER...=10000000000/100000000000     # at most 1,000 at once, and 10,000 in 24 hours
   ```

4. **Everybody reads it back** from the chain, on a machine of their own: `muxledger account show C...`.
5. **The business** is created, with what it accepts and how it is told about things:

   ```sh
   muxledger tenant create --name Acme --account C... --operator-key vault:transit/muxledger-operator
   muxledger asset add Acme USDC:GISSUER...
   muxledger key create Acme --name backend --scopes read,write,withdraw     # the API key, shown once
   muxledger webhook set Acme --url https://acme.example/hooks/muxledger     # its secret, shown once
   muxledger doctor                                                          # is everything right?
   ```

6. The business gets three things: **the API's address, the API key, the webhook secret**. All three belong on its
   server, never in an app or a web page.

## Flow B: the business builds it into its app

From any language, over [REST](docs/api.md). The examples use the [TypeScript client](packages/sdk-js/README.md),
[`@muxledger/sdk`](https://www.npmjs.com/package/@muxledger/sdk), a beta on npm:

```sh
npm install @muxledger/sdk@beta
```

With an AI coding agent, give it the [MuxLedger skill](docs/agent-skills.md); in Claude Code:

```text
/plugin install muxledger --marketplace https://bitbucket.org/crackedstudios/muxledger.git
```

### B1. Connect

```ts
import { MuxLedger } from '@muxledger/sdk';

export const mux = new MuxLedger({
  baseUrl: process.env.MUXLEDGER_URL!, // https://...
  apiKey: process.env.MUXLEDGER_API_KEY!, // mxl_...
});
```

### B2. When someone signs up: create a customer

```ts
export async function onSignUp(user: { id: string }) {
  const customer = await mux.customers.create(
    { external_ref: user.id }, // your own ID for them. No names, no e-mail addresses.
    { idempotencyKey: `signup-${user.id}` },
  );
  await save(user.id, customer.customer_id, customer.address_w);
}
```

The address never changes, and works for every asset that the business accepts. Calling it again with the same key
gives the same customer, so it can be repeated after a crash.

### B3. Show how to deposit

Show `address_w` as text and as a QR code, and say which assets you take. All addresses of one business begin alike, so
show the last characters in bold. The pay page fills in asset and amount, and asks the wallet to sign:

```ts
export const payLink = (addressW: string) =>
  `https://pay.example.com/pay/${addressW}?asset=USDC&amount=25`;
```

### B4. Hear about it: the webhook

```ts
import { verifyWebhook, type WebhookEvent, WebhookVerificationError } from '@muxledger/sdk';

export async function handler(request: Request): Promise<Response> {
  let event: WebhookEvent;
  try {
    event = await verifyWebhook({
      body: await request.text(), // exactly as it came
      signature: request.headers.get('x-muxledger-signature'),
      secret: process.env.MUXLEDGER_WEBHOOK_SECRET!,
    });
  } catch (error) {
    if (error instanceof WebhookVerificationError) return new Response('no', { status: 400 });
    throw error;
  }
  if (await seenBefore(event.id)) return new Response('ok'); // they come at least once

  switch (event.type) {
    case 'deposit.credited':
      await tell(event.data.external_ref, `You received ${event.data.amount} ${event.data.asset}`);
      break;
    case 'withdrawal.confirmed':
      await tell(event.data.external_ref, `Your payout was made: ${event.data.tx_hash}`);
      break;
    case 'withdrawal.failed':
      await tell(event.data.external_ref, `Your payout was not made: ${event.data.error.code}`);
      break;
    default:
      await tellStaff(event); // a deposit without an owner, a mismatch, ...
  }
  await remember(event.id);
  return new Response('ok'); // within 10 seconds
}
```

Do not keep balances of your own: ask MuxLedger for them. If you missed a webhook, it is sent again for 24 hours, and
can be sent again from the dashboard after that.

### B5. Show balance and history

```ts
export async function account(customerId: string) {
  const balances = await mux.customers.balances(customerId); // balance, held, available, per asset
  const { data: entries } = await mux.customers.entries(customerId, { limit: 20 }); // newest first
  return { balances, entries };
}
```

### B6. One customer pays another

```ts
export async function pay(from: string, to: string, amount: bigint, order: string) {
  return mux.transfers.create(
    { from_customer_id: from, to_customer_id: to, asset: 'USDC', amount, memo: order },
    { idempotencyKey: `order-${order}` },
  );
}
```

Instant, free, and not on the chain. The same is how a shop is paid, how a game pays out a prize, or how a salary is
booked.

### B7. A customer withdraws

```ts
export async function withdraw(
  user: { customerId: string },
  request: { id: string; destination: string; amount: bigint },
) {
  await makeSureItIsThem(user); // password, second factor, limits, your own checks
  const payout = await mux.withdrawals.create(
    {
      customer_id: user.customerId,
      asset: 'USDC',
      amount: request.amount, // what arrives
      fee: 500_000n, // 0.05 USDC that you keep, on top. Optional.
      destination: request.destination, // G..., M..., C... or W...
    },
    { idempotencyKey: `payout-${request.id}` }, // so that a repeated click does not pay twice
  );
  return payout.withdrawal_id; // its status: pending, submitted, confirmed or failed
}
```

It answers at once with `pending`. The webhook says how it ended, or `mux.withdrawals.waitFor(id)`.

> **This is the step to protect.** Whoever can make your server call this can pay out a customer's money. Check the
> customer here, and give the `withdraw` scope to this one server only.

### B8. Charge fees

- **On a payout:** `fee`, as above. It is only taken if the payout succeeds.
- **For anything else** (a monthly fee, a sale, a commission): a transfer from the customer to a customer that is
  yours, for instance with the reference `house`.

What was collected is moved to that customer, and paid out like any other money:

```ts
export async function takeOutFees(house: string, treasury: string, amount: bigint, month: string) {
  await mux.transfers.create(
    { from_customer_id: 'fees', to_customer_id: house, asset: 'USDC', amount },
    { idempotencyKey: `fees-${month}` },
  );
  return mux.withdrawals.create(
    { customer_id: house, asset: 'USDC', amount, destination: treasury },
    { idempotencyKey: `fees-out-${month}` },
  );
}
```

### B9. Deposits without an owner

Money that was sent to the `C...` address, or to a customer who is disabled, waits in suspense. Staff assign it in the
dashboard, or the app does, when the customer has proven that it was them:

```ts
export async function claim(suspenseId: string, customerId: string) {
  return mux.suspense.assign(
    suspenseId,
    { customer_id: customerId },
    { idempotencyKey: `claim-${suspenseId}` },
  );
}
```

### B10. Before going live

- Every call that changes something has an idempotency key **from your own data** (an order number, a request ID).
- Amounts are `bigint` or strings everywhere. Never JavaScript numbers.
- The webhook is verified, and each `id` is handled once.
- `failed` payouts are shown with their reason, and the customer's balance is asked for again.
- Somebody is told about `deposit.suspense`, `reconciliation.mismatch`, `outflow.unexpected` and `event.voided`.
- Staff know how to stop payouts.

## Flow C: what a customer of the business does

They use the business's app. They never see MuxLedger.

### C1. Sign up

They get a deposit address. They need no wallet for that, and nothing is paid for it.

### C2. Deposit

| They have                                                       | What they do                                                                                          |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Varial (it was called Freighter until October 2026), up to date | Send to their `W...` address. No memo.                                                                |
| The same, but the app filled in the amount                      | Open the pay page, and confirm in the wallet. (Varial is the only wallet that it connects to so far.) |
| An old version of it                                            | Update it. An old one cannot read such a payment, from the pay page either                            |
| Another wallet                                                  | Not known yet: try it with a small amount. If it refuses `W...`, send to Varial first                 |
| Money at an exchange                                            | Withdraw to a wallet of their own first, then one of the above. Exchanges usually cannot pay `W...`   |

About two seconds after the network has accepted the payment, it is in their balance, and can be spent. There is
nothing to wait for: a closed Stellar ledger is final.

Only what the business accepts may be sent, and only to the `W...` address. [Wallets](docs/wallets.md) says more.

### C3. See the balance

In the app. _Held_ is what is on its way out.

### C4. Pay somebody in the same app

By name, phone number, or whatever the app offers. Instant and free.

### C5. Withdraw

1. They choose **Withdraw**, an amount, and a Stellar address: their own wallet, or somebody else's. An exchange only if
   it gives them an `M...` address: a payout cannot carry a memo, and without it the exchange does not know whose it is.
2. The app checks that it is them.
3. They see _on its way_. On Testnet it took four to six seconds until it was there.
4. They see _done_, with the transaction, or _not done_ with the reason, and then the money is in their balance again.

## Getting money out of a `W...` address

A `W...` address is **not a wallet**. It has no secret key, and nobody can "log in" to it. It says two things: which
pool, and for whom. What is sent there is in the pool the moment it arrives, and in the customer's balance two
seconds later. So money does not leave a `W...` address; it leaves **the customer's balance**, by a payout:

```
 sent to W...  -->  in the pool (C...)  -->  in the customer's balance  -->  payout  -->  any G, M, C or W address
                                             (the books say whose)          (asked for by the business)
```

| Who                                            | How                                                                                                                     |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **A customer**                                 | Presses _Withdraw_ in the business's app ([C5](#c5-withdraw)). The app asks MuxLedger ([B7](#b7-a-customer-withdraws)). |
| **The business**, for a customer or for itself | `POST /v1/withdrawals`, or `mux.withdrawals.create(...)`                                                                |
| **Somebody who tests**                         | The same call, with the API key of the test business. From a shell:                                                     |

```sh
curl -s https://muxledger.example.com/v1/withdrawals \
  -H "authorization: Bearer $MUXLEDGER_API_KEY" -H 'idempotency-key: test-payout-1' \
  -H 'content-type: application/json' \
  -d '{"customer_id":"...","asset":"XLM","amount":"10000000","destination":"G..."}'     # 1 XLM
```

**What decides whether it is made:** the customer has that much _available_; payouts are not paused; books and chain
were found to agree; the destination can receive it (it exists, and has a trustline for the asset); and it is within
the limits that the chain enforces.

**If the server is gone,** the money is not. It is in the pool, and the owners can move it with their admin keys
([Flow E](#flow-e-the-owners-of-the-business)). Who it belongs to is in the database, so that has to have a backup.

## Flow D: the staff of the business

In the dashboard, signed in with an API key that can do no more than they need:

| Page               | What it is for                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| **Overview**       | Do books and chain agree? Are deposits being read, and payouts running? Where is the money?    |
| **Customers**      | Find somebody by reference or address, see balance and history, create, disable or enable them |
| **Withdrawals**    | Follow payouts, pause all of them, resume                                                      |
| **Suspense**       | Assign deposits without an owner                                                               |
| **Reconciliation** | Every comparison of books and chain, and a button for another one                              |
| **Webhooks**       | What was delivered, what was not and why, and a button to send it again                        |

`read` is enough to look. `write` is for customers, suspense and webhooks, `withdraw` for pausing and resuming.

## Flow E: the owners of the business

Not needed in daily life. With their admin keys, on machines of their own, offline:

```sh
muxledger admin build set-limits ... > intent.json      # somebody prepares it
muxledger admin show intent.json                        # each of them reads what it would do,
muxledger admin sign intent.json --key-env MY_KEY       # and signs: for instance 2 of 3
muxledger admin submit intent.json                      # somebody sends it
```

They can change limits (`set-limits`), accept another asset (`add-token`), replace keys (`add-signer`,
`remove-signer`), change how many of them it takes (`set-threshold`), **move money** (`transfer`), and undo a freeze
(`unfreeze`). A **guardian** can freeze the pool alone, at once: `muxledger account freeze C... --key-env MY_KEY`. From
then on only the owners can do anything.

## What happens inside

**A deposit.** The _ingestor_ asks a Stellar RPC for events, decodes them strictly, and in one database transaction
books each of them, writes the webhook, and remembers how far it got. All of that happens, or none of it. An event
can be booked once only, whatever is repeated.

**A payout.**

```
 requested              signed                          seen on-chain
 +---------+           +-----------+                    +-----------+
 | pending | --------> | submitted | -----------------> | confirmed |
 +---------+           +-----------+                    +-----------+
    ^   |                    |
    |   +--> failed          |  only when it is proven that it cannot happen any more
    +------------------------+
```

The amount is held at once. Before anything is signed, the books have to be found equal to the chain, every event
included, as a _second_ RPC of another provider sees it. The signature is written down before it is sent. All
signatures for one payout have the same nonce, and the chain accepts a nonce once: that is why it cannot be paid twice.

**Reconciliation.** Every five minutes, and after every payout: what the pool holds, against what the books say it
should hold, at exactly the same ledger; and every event against the one that was booked. A difference stops payouts
and tells everybody. Nothing resumes by itself.

**The books** are double entry, in Postgres. The database itself refuses what does not balance, what is negative, and
any change of what was written before. Each service has rights of its own, and no more than it needs.

More, and why: [Architecture](docs/architecture.md).

## When something goes wrong

| What happens                                               | What the customer sees                    | What to do                                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Sent to the `C...` address, without a number               | Nothing yet                               | It is in suspense. They give the transaction, and prove that it was theirs; staff assign it                  |
| Sent an asset that the business does not take              | Nothing                                   | It is in the pool, and not lost. Owners can send it back                                                     |
| Sent to another customer's address                         | Nothing                                   | Deposits are final. If the other one agrees: a transfer                                                      |
| Payout to an exchange, to an address without an `M`        | Done, but the exchange does not credit it | A payout carries no memo. The customer has to ask the exchange. Say so in the app                            |
| Wrong payout address                                       | Done, at that address                     | Payouts are final as well. Let them confirm the address, or keep lists of known ones                         |
| Payout address without a trustline, or that does not exist | Not done, with the reason                 | They fix it, and try again. The money is in their balance                                                    |
| Payout above a limit                                       | Not done, with the reason                 | Wait for the window to pass, or the owners raise the limit                                                   |
| The server is down for an hour                             | Deposits and payouts are late             | Start it again. It reads what it missed (up to about a week, from a usual RPC)                               |
| A webhook did not arrive                                   | The app is late                           | It is sent again, with the same `id`                                                                         |
| Books and chain disagree                                   | Payouts are late                          | Payouts have stopped by themselves. The [runbook](docs/operations.md#books-and-chain-disagree)               |
| The server or the operator key is stolen                   | Payouts stop                              | A guardian freezes the pool. The most that can be lost is the limit per window                               |
| An owner loses their key                                   | Nothing                                   | The others replace it. If more are lost than the threshold allows, nobody can: so 2 of 3, not 2 of 2         |
| The database is lost                                       | Payouts stop                              | Restore a [backup](docs/operations.md#the-database-was-restored). It notices by itself what it has forgotten |

## Who pays what

|                                    | Costs                                                                                   | Paid by                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Creating a customer and an address | Nothing                                                                                 |                                                               |
| A deposit                          | Stellar's network fee, a small fraction of an XLM                                       | The sender, in their wallet                                   |
| A transfer between customers       | Nothing                                                                                 |                                                               |
| A payout                           | Stellar's network fee. On Testnet in November 2026, 0.008 XLM (XLM) and 0.03 XLM (USDC) | The fee account of whoever runs the server. It needs some XLM |
| Your own fee                       | What you ask for ([B8](#b8-charge-fees))                                                | The customer, from their balance                              |
| The server                         | A small virtual machine, to begin with                                                  | Whoever runs it                                               |
| Keeping the contracts alive        | Rent on the chain, now and then (`account extend`)                                      | Whoever runs the server                                       |

## Who has to trust whom

- **Customers trust the business.** It holds their money, as a bank or an exchange does. The chain proves what the pool
  holds, not whose it is.
- **The business trusts its owners:** as many of them as the threshold says can move everything.
- **Nobody has to trust the server with everything:** it can pay out up to the limits, and can be frozen.
- **The makers of this software hold no key and no money,** and cannot reach either.

**Holding other people's money is regulated in most countries.** Licences, identity checks, sanctions and taxes are the
business's to look after. MuxLedger does none of that for you.

## Reference

**Scopes of an API key:** `read` (look at everything of the business), `write` (customers, transfers, suspense,
webhooks), `withdraw` (payouts, pause and resume). They do not include each other.

| What for  | Calls                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------- |
| Customers | `POST/GET /v1/customers`, `GET/PATCH /v1/customers/:id`, `GET .../balances`, `GET .../entries`    |
| Transfers | `POST /v1/transfers`, `GET /v1/transfers/:id`                                                     |
| Payouts   | `POST/GET /v1/withdrawals`, `GET /v1/withdrawals/:id`, `POST /v1/withdrawals/pause`, `.../resume` |
| Suspense  | `GET /v1/suspense`, `POST /v1/suspense/:id/assign`                                                |
| Checks    | `GET /v1/status`, `GET /v1/reconciliation`, `.../history`, `POST .../run`, `GET /v1/assets`       |
| Webhooks  | `GET /v1/webhooks/deliveries`, `POST .../:id/redeliver`                                           |

| Webhook                                                         | When                                     |
| --------------------------------------------------------------- | ---------------------------------------- |
| `deposit.credited`                                              | A customer received money                |
| `deposit.suspense`                                              | Money arrived that belongs to nobody yet |
| `withdrawal.confirmed`, `withdrawal.failed`                     | How a payout ended                       |
| `reconciliation.mismatch`, `outflow.unexpected`, `event.voided` | Something is wrong: tell your staff      |

Errors, limits and every field: [API](docs/api.md). All commands: `muxledger --help`.

## Try it on your machine

Docker, Node 24 (22.12 or later works) and pnpm. Nothing leaves your machine.

```sh
pnpm install
pnpm build:ts
pnpm dev:up      # Postgres, Vault, and a Stellar network of your own on Protocol 30
pnpm demo        # a business with customers, deposits and payouts; prints an API key
```

Then, for the dashboard, with the API key from the demo to sign in:

```sh
MUXLEDGER_API_URL=http://127.0.0.1:8090 STELLAR_RPC_URL=http://localhost:8000/rpc \
DASHBOARD_SECRET=$(openssl rand -hex 32) DASHBOARD_INSECURE_COOKIE=true \
  pnpm --filter @muxledger/dashboard dev
```

On Testnet, with real wallets: [On one server](docs/vps.md).

**An example of a business** is in [`apps/acme`](apps/acme/README.md): sign up, deposit, send, withdraw, and a panel
that shows what its server asks of MuxLedger. All of flows B and C, in about 400 lines.

## More documentation

The pages in [`docs/`](docs/README.md) are also a website, with a quickstart and guides for developers:
`pnpm --filter @muxledger/docs start`.

|                                             |                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------- |
| [Quickstart](docs/quickstart.md)            | A deposit, a transfer and a payout on Testnet, in ten minutes          |
| [Guides](docs/guides/README.md)             | Customers, deposits, transfers, payouts, webhooks, errors, going live  |
| [Architecture](docs/architecture.md)        | How it works, and why payouts cannot happen twice                      |
| [API](docs/api.md)                          | Endpoints, errors, webhooks                                            |
| [SDK](docs/sdk.md)                          | The TypeScript client: every method and type                           |
| [Agent skills](docs/agent-skills.md)        | The MuxLedger skill for Claude Code, Codex, Cursor and other agents    |
| [Self-hosting](docs/self-hosting.md)        | From nothing to a running business                                     |
| [Sign-in with a wallet](docs/onboarding.md) | Developers make businesses of their own, on a server that you run      |
| [On one server](docs/vps.md)                | The same on one virtual server, with HTTPS                             |
| [On Render](docs/render.md)                 | Testnet, without a server of one's own                                 |
| [On Vercel](docs/vercel.md)                 | The dashboard, if it is to be somewhere else                           |
| [Contributing](docs/contributing.md)        | Working on the SDK, the rest, and these docs                           |
| [Publishing](docs/publishing.md)            | The SDK, on npm                                                        |
| [Operations](docs/operations.md)            | Alerts and runbooks                                                    |
| [Security](docs/security.md)                | Who can do what, limits, checklist for Mainnet                         |
| [Testing](docs/testing.md)                  | What is tested and how to run it                                       |
| [Wallets](docs/wallets.md)                  | Who can pay a `W...` address                                           |
| [Verified](docs/verified.md)                | What was verified about Protocol 30 and its tools, and what it changed |
| [Contracts](contracts/README.md)            | The smart account and its policies                                     |

```
contracts/            pooled smart account and policies (Rust, OpenZeppelin)
packages/
  stellar/            W... codec, events, authorization, submission      Apache-2.0
  ingestor/           RPC poller, cursor, backfill                       Apache-2.0
  core/               ledger, posting rules, invariants
  withdrawals/        payout worker
  reconciler/         books against chain
  webhooks/           outbox dispatcher
  api/                REST server
  sdk-js/             client for businesses
apps/
  muxledger/          the services and the command line
  dashboard/          admin UI and hosted pay page
  acme/               an example of a business that uses all this
deploy/               Docker Compose, migrations
test/                 database, integration, chaos and soak tests
docs/
```

## Licence

[MIT](LICENSE), but for `packages/stellar` and `packages/ingestor`, which are Apache-2.0.
