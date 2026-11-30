# @muxledger/sdk

Client for the API of [MuxLedger](https://bitbucket.org/crackedstudios/muxledger): virtual accounts for Stellar
smart accounts.

> **Beta, for Testnet.** MuxLedger has not been audited, and this may still change. Do not use it with money that
> matters.

```sh
npm install @muxledger/sdk@beta
```

Node 22 or later, Deno, or Bun. It has no dependencies, and needs nothing but web standards (`fetch`, WebCrypto), so
edge runtimes should do as well. Keep it on your server, and use `https://` outside of a private network: the API key
can move money.

```ts
import { MuxLedger } from '@muxledger/sdk';

const mux = new MuxLedger({
  baseUrl: 'https://muxledger.example.com',
  apiKey: process.env.MUXLEDGER_API_KEY!,
});

const customer = await mux.customers.create(
  { external_ref: 'user_8841' },
  { idempotencyKey: 'signup-8841' },
);
customer.address_w; // their deposit address, for good

await mux.customers.balances(customer.customer_id); // [{ asset, balance, held, available }]

await mux.transfers.create(
  { from_customer_id, to_customer_id, asset: 'USDC', amount: 5_000_000n },
  { idempotencyKey: 'order-551' },
);

const payout = await mux.withdrawals.create(
  { customer_id, asset: 'USDC', amount: 250_000_000n, destination: 'G...' },
  { idempotencyKey: 'payout-9920' },
);
await mux.withdrawals.waitFor(payout.withdrawal_id); // or listen for webhooks
```

Amounts are integers in the smallest unit: `bigint` or a string of digits going in, strings coming
out. Never numbers.

**Retries.** Network failures, timeouts, 429 and 5xx are retried, always with the same idempotency
key, so a call never takes effect twice. Pass `idempotencyKey` from your own data so that this also
holds across a crash of your process.

**Errors.** `MuxLedgerError` has `status`, `code` and `details`: the API refused. After a
`MuxLedgerConnectionError` the outcome is unknown; repeat the call with the same key. Redirects are not followed:
the key would go wherever they lead.

**Pages.** `for await (const e of mux.all((p) => mux.customers.entries(id, p), {}))`.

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
  case 'deposit.credited':
    event.data.external_ref;                               // typed by event
}
```
