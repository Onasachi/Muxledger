<!-- Copied from docs/guides/deposits.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Deposits

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

A deposit is a payment to a customer's `W...` address. You do not start it, and you do not confirm it: the customer pays,
MuxLedger notices, credits them, and tells you.

## Show the address

Show `address_w` as text and as a QR code, and say which assets you take. All addresses of one business begin alike, so
show the last characters in bold: that is what people compare.

```ts
const assets = await mux.assets.list(); // what the business accepts
```

Only listed assets are credited. Anything else sent to the address arrives in the pool, but nobody is credited with it
([below](#other-tokens)).

## What the customer does

They send to the address from a wallet that knows `W...` addresses, without a memo. [Wallets](wallets.md) says which
ones are known to work; today that is Varial (called Freighter until October 2026) from 5.52.0. Exchanges usually cannot
pay a `W...` address: customers withdraw to a wallet of their own first.

**The pay page** saves them typing. If the operator has set `PUBLIC_PAY=true`, the dashboard serves a page that fills in
asset and amount and asks the browser wallet to sign:

```ts
export const payLink = (addressW: string) =>
  `https://pay.example.com/pay/${addressW}?asset=USDC&amount=25`;
```

It needs a wallet that can read a transaction with a `W...` address in it, and for now connects to Varial only.

## What happens then

1. The payment lands in a ledger. The pool holds the money from that moment; a closed Stellar ledger is final.
2. MuxLedger reads the token's event, which names the pool and the customer's number, and in one database transaction
   credits the customer and writes the webhook. Every event is booked once, however often it is read.
3. You receive `deposit.credited`, about two seconds after the ledger closed. (On Testnet, 1.4 seconds was the median of
   300 deposits.)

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

Tell the customer, and show the balance from `mux.customers.balances`. The money can be spent at once.

## Money without an owner

Some deposits cannot be credited to anybody. They wait in **suspense**, and you get `deposit.suspense`:

| `reason`            | Why                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------ |
| `no_id`             | It was sent to the pool's `C...` address, without a customer number                  |
| `unknown_id`        | The number in the address belongs to no customer (0 never does)                      |
| `unusable_id`       | The event carries an ID that is not a number, for instance one made from a text memo |
| `customer_disabled` | The customer is disabled                                                             |
| `asset_disabled`    | The asset is listed, but switched off                                                |

Staff assign it in the dashboard, or your app does, once the customer has proven that it was theirs (for instance by
the transaction hash and the address it came from):

```ts
const open = await mux.suspense.list({ status: 'open' });

export async function claim(suspenseId: string, customerId: string) {
  return mux.suspense.assign(
    suspenseId,
    { customer_id: customerId },
    { idempotencyKey: `claim-${suspenseId}` },
  );
}
```

A deposit is assigned once (`already_assigned`), and the customer then receives `deposit.credited` with the
`suspense_id`.

## Other tokens

Anybody can send any token to a `W...` address, including one that calls itself USDC. Only the contracts of the listed
assets count; everything else is ignored and stays in the pool, where only the owners can move it. You can see it:

```ts
await mux.assets.unlisted(); // tokens somebody sent to the pool
await mux.assets.ignored({ limit: 20 }); // the latest payments in them
```

What such a token says about itself is a claim, not a fact.

## When something goes wrong

| What happened                            | What to do                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| Sent to the `C...` address               | It is in suspense. They give the transaction and prove it was theirs           |
| Sent an asset the business does not take | It is in the pool and not lost. The owners can send it back                    |
| Sent to another customer's address       | Deposits are final. If the other one agrees: a [transfer](transfers.md)        |
| Nothing arrives                          | Look for the transaction on a block explorer: did it reach the `W...` address? |
