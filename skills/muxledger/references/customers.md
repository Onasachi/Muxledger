<!-- Copied from docs/guides/customers.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Customers and balances

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

A customer is someone who uses your app, as MuxLedger knows them: an ID, your reference for them, and a `W...` address.

## Create one when someone signs up

```ts
export async function onSignUp(user: { id: string }) {
  const customer = await mux.customers.create(
    { external_ref: user.id }, // your own ID for them
    { idempotencyKey: `signup-${user.id}` },
  );
  await save(user.id, customer.customer_id, customer.address_w);
}
```

```json
{
  "customer_id": "01a22486-e85e-78ea-bf5f-3e22ded88d28",
  "external_ref": "user_8841",
  "address_w": "WDOROGOUTWNWG4KHCSXJEWA7XFMAQIZ6N4QCSVTXP6LPZRHSJ22KAAAAAFMSEC6SKU7SQ",
  "muxed_id": "1482334917205",
  "status": "active",
  "created_at": "2026-11-28T23:40:21.114Z"
}
```

- **`external_ref`** is your ID for them, unique within the business. Use an opaque ID: no names, no e-mail
  addresses. A second customer with the same reference is refused with `customer_exists`.
- **`address_w`** never changes and works for every asset the business accepts. Creating a customer costs nothing,
  on the chain or anywhere else.
- **`muxed_id`** is the number inside the address: an unsigned 64-bit integer, as a string. Keep it a string; a
  JavaScript number cannot hold every value.
- The **idempotency key** makes the call safe to repeat: after a crash, a timeout or a double click, the same key gives
  the same customer. Derive it from your own data, as above.

## Find one

```ts
await mux.customers.get(customerId);
await mux.customers.list({ external_ref: 'user_8841' }); // by your reference
await mux.customers.list({ match: 'W...' }); // exactly: a reference, address, muxed ID or ID
await mux.customers.list({ search: 'user_88' }); // also part of a reference
```

Lists come in pages: `{ data, next_cursor }`. Pass `next_cursor` as `cursor` for the next one, or let the SDK walk them:

```ts
for await (const customer of mux.all((p) => mux.customers.list(p), { limit: 200 })) {
  // ...
}
```

## Show the balance

```ts
const balances = await mux.customers.balances(customerId);
// [{ asset: 'USDC', decimals: 7, balance: '250000000', held: '0', available: '250000000' }]
```

There is one entry for every asset the business accepts, with zeros at first.

| Field       | Meaning                                                 |
| ----------- | ------------------------------------------------------- |
| `balance`   | What the customer owns                                  |
| `held`      | What is held for payouts that are under way             |
| `available` | `balance` minus `held`: what they can spend or withdraw |

Amounts are strings of digits in the smallest unit. Divide by `10 ** decimals` only to show them, and never do sums with
JavaScript numbers: use `BigInt`.

```ts
const format = (amount: string, decimals: number) => {
  const units = BigInt(amount);
  const scale = 10n ** BigInt(decimals);
  const fraction = (units % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${units / scale}.${fraction}` : `${units / scale}`;
};
```

Do not keep balances of your own: ask MuxLedger when you show them. It is the only place that knows about every
deposit, transfer and payout.

## Show the history

```ts
const { data: entries, next_cursor } = await mux.customers.entries(customerId, {
  limit: 20,
  asset: 'USDC',
});
```

Newest first. Each entry has a signed `amount`, the `balance_after`, and a `reason`:

| `reason`                       | What happened                                   |
| ------------------------------ | ----------------------------------------------- |
| `deposit`                      | Money arrived at their address                  |
| `assignment`                   | A deposit without an owner was given to them    |
| `transfer`                     | They paid somebody, or somebody paid them       |
| `withdrawal`                   | A payout                                        |
| `fee`                          | The fee you charged on a payout                 |
| `void`                         | A deposit that never happened was taken back    |
| `repayment`                    | What was still owed after that, paid back since |
| `opening`, `adjust`, `outflow` | Corrections by an operator; rare                |

`ref_type` and `ref_id` say which transfer, payout or deposit it belongs to, and `ledger` where it is on the chain.

## Disable one

```ts
await mux.customers.update(
  customerId,
  { status: 'disabled' },
  { idempotencyKey: `disable-${customerId}` },
);
```

A disabled customer keeps their money and their address, but cannot take part in transfers or payouts
(`customer_disabled`), and deposits to their address go to [suspense](deposits.md#money-without-an-owner). Set
`status: 'active'` to undo it.
