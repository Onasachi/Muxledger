<!-- Copied from docs/guides/webhooks.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Webhooks

MuxLedger tells your server about deposits and payouts by sending signed `POST` requests to one HTTPS address of yours.

## Setting the address

Whoever runs your MuxLedger sets it, and gives you the secret, which is shown once:

```sh
muxledger webhook set <business> --url https://your-app.example.com/hooks/muxledger
muxledger webhook rotate <business>     # a new secret; the old one stays valid for 24 hours
```

Until an address is set, events wait: the dashboard's _Webhooks_ page lists them as **pending, with no tries**. Nothing
is lost; they are sent once there is somewhere to send them.

Webhooks only go to `https://` addresses (unless the server sets `WEBHOOK_ALLOW_HTTP=true`, for local development), never
follow redirects, and never reach link-local addresses or the metadata services of clouds. A server where developers sign
in to make their own businesses (`WEBHOOK_ALLOW_PRIVATE_NETWORKS=false`) does not send them to itself or to private
networks either: the address has to be one that the whole internet can reach.

## Handling one

```ts
import { verifyWebhook, type WebhookEvent, WebhookVerificationError } from '@muxledger/sdk';

export async function handler(request: Request): Promise<Response> {
  let event: WebhookEvent;
  try {
    event = await verifyWebhook({
      body: await request.text(), // exactly as it came
      signature: request.headers.get('x-muxledger-signature'),
      secret: process.env.MUXLEDGER_WEBHOOK_SECRET!, // whsec_...
    });
  } catch (error) {
    if (error instanceof WebhookVerificationError) {
      return new Response('no', { status: 400 });
    }
    throw error;
  }
  if (await seenBefore(event.id)) return new Response('ok'); // they come at least once

  switch (event.type) {
    case 'deposit.credited':
      await tell(event.data.external_ref, `Received ${event.data.amount} ${event.data.asset}`);
      break;
    case 'withdrawal.confirmed':
      await tell(event.data.external_ref, `Payout made: ${event.data.tx_hash}`);
      break;
    case 'withdrawal.failed':
      await tell(event.data.external_ref, `Payout not made: ${event.data.error.code}`);
      break;
    default:
      await tellStaff(event); // money without an owner, a mismatch, ...
  }
  await remember(event.id);
  return new Response('ok'); // within 10 seconds
}
```

`event` is typed by `type`: TypeScript knows which fields `data` has in each branch.

**Verify the raw body.** The signature is over the bytes that were sent. A framework that parses JSON first changes them:

```ts
// Express
const raw = express.raw({ type: 'application/json' });

app.post('/hooks/muxledger', raw, async (req, res) => {
  const event = await verifyWebhook({
    body: req.body.toString('utf8'),
    signature: req.get('x-muxledger-signature'),
    secret: process.env.MUXLEDGER_WEBHOOK_SECRET!,
  });
  // ...
  res.sendStatus(200);
});
```

In a Next.js route handler, `await request.text()` is the raw body.

**Answer quickly.** Any 2xx within 10 seconds counts as delivered. Do slow work afterwards, in a queue.

**Deduplicate on `id`.** Delivery is at least once. What can only happen once (a deposit, a payout) keeps its `id`, even
if MuxLedger's database was restored from a backup and reports it again.

**Do not rely on order.** Use `ledger`, and ask the API, where order matters.

## Retries

Anything but a 2xx in time is tried again, with growing pauses (from seconds up to an hour apart), for 24 hours. After
that the event is marked _failed_. You can send any event again, from the dashboard or the API; your deduplication makes
that safe:

```ts
const { data } = await mux.webhooks.deliveries({ status: 'failed' });
for (const delivery of data) await mux.webhooks.redeliver(delivery.event_id);
```

If you missed some, do not rebuild balances from webhooks: ask the API (`mux.customers.balances`).

## Events

| Type                      | When                                                                         | Do                                  |
| ------------------------- | ---------------------------------------------------------------------------- | ----------------------------------- |
| `deposit.credited`        | A customer received money, on arrival or from suspense                       | Tell the customer                   |
| `deposit.suspense`        | Money arrived that belongs to nobody yet                                     | Tell staff                          |
| `withdrawal.confirmed`    | A payout was seen on the chain                                               | Tell the customer                   |
| `withdrawal.failed`       | A payout will not happen; the money is back in the balance                   | Tell the customer, and why          |
| `reconciliation.mismatch` | Books and chain disagree. Payouts have stopped                               | Tell staff at once                  |
| `outflow.unexpected`      | Money left the pool that MuxLedger did not send                              | Tell staff at once                  |
| `event.voided`            | A deposit or payout reported before never happened, and an operator undid it | Tell staff; correct what you showed |

Every field of each is in the [API reference](api.md#webhooks), and typed in the SDK.

## Without the SDK

`X-MuxLedger-Signature` is `t=<unix seconds>,v1=<hex>`. `v1` is HMAC-SHA256 over `<t>.<raw body>`, keyed with the part
of the secret after `whsec_`, base64url-decoded. Reject a timestamp more than five minutes off. While a secret is being
rotated there are two `v1` values, and either one is good.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(rawBody, header, secret, now = Date.now() / 1000) {
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!t || Math.abs(now - Number(t)) > 300) return false;
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64url');
  const expected = createHmac('sha256', key).update(`${t}.${rawBody}`).digest();
  return parts.some(
    ([k, v]) =>
      k === 'v1' && /^[0-9a-f]{64}$/.test(v) && timingSafeEqual(Buffer.from(v, 'hex'), expected),
  );
}
```
