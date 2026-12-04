# @muxledger/sdk

Client for the API of [MuxLedger](https://bitbucket.org/crackedstudios/muxledger): Stellar accounts that the customers
of your app hold themselves, and payments that they approve.

> **Beta, for Testnet.** MuxLedger has not been audited, and this may still change. Do not use it with money that
> matters.

```sh
npm install @muxledger/sdk@beta
```

Node 22 or later, Deno, or Bun. It has no dependencies, and needs nothing but web standards (`fetch`, WebCrypto), so
edge runtimes should do as well. Keep it on your server, and use `https://` outside of a private network: the API key
asks your customers for payments in your name.

```ts
import { MuxLedger } from '@muxledger/sdk';

const mux = new MuxLedger({
  baseUrl: 'https://muxledger.example.com',
  apiKey: process.env.MUXLEDGER_API_KEY!,
});

const { account, set_up } = await mux.accounts.create(
  { external_ref: 'user_8841' },
  { idempotencyKey: 'account-8841' },
);
set_up.url; // send your customer here: they make it with a passkey, or connect their wallet

// Once they have made it (or on the webhook account.ready): where they are paid.
(await mux.accounts.get(account.account_id)).deposit_address; // W... for a passkey account, M... for a wallet

await mux.accounts.balances(account.account_id); // [{ asset, balance, ... }], read from the network

const payment = await mux.payments.create(
  account.account_id,
  { asset: 'USDC', amount: 250_000_000n, destination: 'G...' },
  { idempotencyKey: 'payment-9920' },
);
payment.url; // they approve it, or decline it, there
await mux.payments.waitFor(payment.payment_id); // or listen for webhooks
```

Only your customers can move what is in their accounts. A business with a pooled account, made before December 2026,
also has `mux.customers`, `mux.transfers` and `mux.withdrawals`
([pooled accounts](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md)).

Amounts are integers in the smallest unit: `bigint` or a string of digits going in, strings coming
out. Never numbers.

**Retries.** Network failures, timeouts, 429 and 5xx are retried, always with the same idempotency
key, so a call never takes effect twice. Pass `idempotencyKey` from your own data so that this also
holds across a crash of your process.

**Errors.** `MuxLedgerError` has `status`, `code` and `details`: the API refused. After a
`MuxLedgerConnectionError` the outcome is unknown; repeat the call with the same key. Redirects are not followed:
the key would go wherever they lead.

**Pages.** `for await (const d of mux.all((p) => mux.accounts.deposits(id, p), {}))`.

## Webhooks

```ts
import { verifyWebhook } from '@muxledger/sdk';

const event = await verifyWebhook({
  body: await request.text(),
  signature: request.headers.get('x-muxledger-signature'),
  secret: process.env.MUXLEDGER_WEBHOOK_SECRET!,
});
if (await alreadyHandled(event.id)) return;
switch (event.type) {
  case 'payment.confirmed':
    event.data.payment.tx_hash;                            // typed by event
}
```
