<!-- Copied from docs/guides/transfers.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Transfers

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

A transfer moves money from one customer to another inside the books: instantly, for free, and without a transaction on
the chain. It is how customers pay each other, how a shop is paid, how a game pays out a prize, or how a salary is booked.

```ts
export async function pay(from: string, to: string, amount: bigint, order: string) {
  return mux.transfers.create(
    { from_customer_id: from, to_customer_id: to, asset: 'USDC', amount, memo: order },
    { idempotencyKey: `order-${order}` },
  );
}
```

```json
{
  "transfer_id": "01a2248f-0c51-7b0e-a1d4-5d0c9f4a2e10",
  "from_customer_id": "01a22486-...",
  "to_customer_id": "01a22487-...",
  "asset": "USDC",
  "amount": "5000000",
  "memo": "551",
  "created_at": "2026-11-28T23:41:02.551Z"
}
```

- It is done when the call returns. Both customers' balances and histories show it at once.
- `amount` is a `bigint` or a string of digits, in the smallest unit. The sender needs that much **available**,
  or it is refused with `insufficient_funds`, and `details.available` says how much there is.
- `memo` is yours, for the history. It never goes on the chain.
- The **idempotency key** from your own data (an order number) makes sure that a repeated request pays once.
- Both customers have to be active (`customer_disabled`).

There is no webhook for a transfer: your server made it, and the answer is the confirmation.

## Paying another customer's `W...` address

Do not pay out to an address of the same pool: that would be a transaction on the chain to move money to where it
already is. Such a payout is refused with `use_internal_transfer`. Look the customer up by their address and transfer:

```ts
const { data } = await mux.customers.list({ match: addressW });
if (data[0]) await pay(fromId, data[0].customer_id, amount, orderId);
```

## Fees you collect

A fee on a payout is set on the payout itself ([Payouts](payouts.md#fees)), and collects in a books account named
`fees`. To charge for anything else (a monthly fee, a sale, a commission), transfer from the customer to a customer that
is yours, for instance with the reference `house`.

To take out what was collected, transfer from `fees` to that customer, and pay it out like any other money:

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

What has collected so far is in `mux.assets.list()`, under `totals.fees`.
