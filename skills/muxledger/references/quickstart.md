<!-- Copied from docs/quickstart.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Quickstart

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

From nothing to a deposit, a transfer and a payout on Testnet, with the TypeScript SDK. About ten minutes.

## What you need

- **Node 22 or later.** (Deno and Bun work as well.)
- **A MuxLedger API on Testnet**: its URL, and an API key with the scopes `read`, `write` and `withdraw`, for a
  business that accepts XLM. If somebody runs MuxLedger for you, ask them. If you run it yourself,
  [Self-hosting](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/self-hosting.md) or [On one server](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/vps.md) sets it up, and these two commands give you the rest:

  ```sh
  muxledger asset add <business> native
  muxledger key create <business> --name quickstart --scopes read,write,withdraw    # shown once
  ```

  Where the server offers sign-in with a wallet, you make the business and the key yourself, in its dashboard:
  [Your own business](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/guides/your-own-business.md).

- **A Testnet wallet that can send to a `W...` address**: Varial (called Freighter until October 2026), 5.52.0 or later,
  switched to Testnet and funded with Friendbot. [Wallets](wallets.md) lists what else is known to work.

> Testnet money has no value, but the API key can move it: keep it out of anything you commit.

## 1. Install the SDK

```sh
mkdir muxledger-quickstart && cd muxledger-quickstart
npm init -y && npm pkg set type=module
npm install @muxledger/sdk@beta
```

Put the URL and the key in `.env`:

```sh
MUXLEDGER_URL=https://muxledger.example.com
MUXLEDGER_API_KEY=mxl_...
```

## 2. Connect

`mux.mjs`, used by every step below:

```js
import { MuxLedger } from '@muxledger/sdk';

export const mux = new MuxLedger({
  baseUrl: process.env.MUXLEDGER_URL,
  apiKey: process.env.MUXLEDGER_API_KEY,
});
```

`status.mjs`:

```js
import { mux } from './mux.mjs';

const status = await mux.status();
console.log(status.tenant.name); // the business
console.log(status.network_passphrase); // Test SDF Network ; September 2015
console.log(status.ingestion.lag, 'ledgers behind');
```

```sh
node --env-file=.env status.mjs
```

If it says `unauthorized`, the key is wrong; if
it cannot connect, the URL is.

## 3. Create a customer

`customer.mjs`:

```js
import { mux } from './mux.mjs';

const ref = process.argv[2]; // your own ID for them
const customer = await mux.customers.create(
  { external_ref: ref },
  { idempotencyKey: `signup-${ref}` },
);
console.log(customer.customer_id, customer.address_w);
```

```sh
node --env-file=.env customer.mjs alice
node --env-file=.env customer.mjs bob
```

Each prints an ID and a `W...` address. The address is theirs for good and works for every asset the business accepts.
Run it again: you get the same customer, because the idempotency key is the same.

## 4. Deposit

In the wallet, send **10 XLM** to Alice's `W...` address. No memo. Then watch her balance:

`balance.mjs`:

```js
import { mux } from './mux.mjs';

const id = process.argv[2];
for (;;) {
  const balances = await mux.customers.balances(id);
  console.log(balances.map((b) => `${b.asset} ${b.available}`).join(', '));
  if (balances.some((b) => b.balance !== '0')) break;
  await new Promise((resolve) => setTimeout(resolve, 2_000));
}
```

```sh
node --env-file=.env balance.mjs <alice's customer_id>
```

After a second or two: `XLM 100000000`. Amounts are whole numbers in the smallest unit, and XLM has 7 decimals, so that
is 10 XLM. A closed Stellar ledger is final: there is nothing more to wait for.

## 5. Pay Bob

`transfer.mjs`:

```js
import { mux } from './mux.mjs';

const [from, to] = process.argv.slice(2);
const transfer = await mux.transfers.create(
  { from_customer_id: from, to_customer_id: to, asset: 'XLM', amount: 25_000_000n },
  { idempotencyKey: 'quickstart-lunch' },
);
console.log(transfer.transfer_id);
```

```sh
node --env-file=.env transfer.mjs <alice's customer_id> <bob's customer_id>
```

Bob has 2.5 XLM at once. Nothing happened on the chain, and it cost nothing.

## 6. Pay out

Send 5 XLM from Alice's balance to your wallet. `payout.mjs`:

```js
import { mux } from './mux.mjs';

const [customerId, destination] = process.argv.slice(2);
const payout = await mux.withdrawals.create(
  { customer_id: customerId, asset: 'XLM', amount: 50_000_000n, destination },
  { idempotencyKey: 'quickstart-payout-1' },
);
console.log(payout.status); // pending: queued, and the amount is held

const done = await mux.withdrawals.waitFor(payout.withdrawal_id);
console.log(done.status, done.tx_hash ?? done.error);
```

```sh
node --env-file=.env payout.mjs <alice's customer_id> <your wallet's G... address>
```

`pending`, then after some seconds `confirmed` and a transaction hash; the XLM is in your wallet. If it says `failed`, the
error says why, and the money is back in Alice's balance.

## 7. Hear about it

In an app you would not poll: MuxLedger sends a signed webhook for every deposit and payout. Whoever runs your
MuxLedger points the business's webhooks at your HTTPS endpoint:

```sh
# prints the secret, once
muxledger webhook set <business> --url https://your-app.example.com/hooks/muxledger
```

Then [Webhooks](webhooks.md) shows how to verify and handle them. Until an address is set, deliveries wait in the
dashboard as _pending_, with no tries.

## Try it without a wallet

On your own machine, with Docker, a whole MuxLedger with a private Stellar network and some data in it:

```sh
git clone https://bitbucket.org/crackedstudios/muxledger.git && cd muxledger
pnpm install && pnpm build:ts
pnpm dev:up     # Postgres, Vault, and a Stellar network on Protocol 30
pnpm demo       # a business with customers and payments; prints the API's URL and a key
```

Point `.env` at what it prints, and steps 2 and 3 work against it. Its customers already hold USDC, so transfers between
them work as well, with `asset: 'USDC'` (list them with `mux.customers.list()`). That business does not take XLM, and its
deposits and payouts are made by the demo itself: look at them in the dashboard, as the demo explains.

## Next

- [Guides](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/guides/README.md): customers, deposits, transfers, payouts, webhooks, errors.
- [Going live](going-live.md): what to check before real money.
- [SDK](sdk.md): every method.
