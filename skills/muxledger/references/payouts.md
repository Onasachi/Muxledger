<!-- Copied from docs/guides/payouts.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Payouts

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

A payout (a _withdrawal_ in the API) sends money from a customer's balance to any Stellar address. It is the one thing
in MuxLedger that moves money out of the pool, so it is the one to protect.

## Ask for one

```ts
export async function withdraw(
  user: { customerId: string },
  request: { id: string; destination: string; amount: bigint },
) {
  await makeSureItIsThem(user); // password, second factor, limits: your own checks
  const payout = await mux.withdrawals.create(
    {
      customer_id: user.customerId,
      asset: 'USDC',
      amount: request.amount, // what arrives
      fee: 500_000n, // 0.05 USDC that you keep, on top. Optional.
      destination: request.destination, // G..., M..., C... or W...
    },
    { idempotencyKey: `payout-${request.id}` }, // a repeated click does not pay twice
  );
  return payout.withdrawal_id;
}
```

> **This is the step to protect.** Whoever can make your server call this can pay out a customer's money. Check the customer
> here, and give the `withdraw` scope to this one server only.

The answer comes at once, with status `pending`: the amount (and the fee) is held, so it can no longer be spent.

## How it goes

| Status      | Meaning                                                              |
| ----------- | -------------------------------------------------------------------- |
| `pending`   | Queued. The amount is held                                           |
| `submitted` | Signed. It can happen from now on, and cannot be cancelled           |
| `confirmed` | Seen on the chain. Final, unless `event.voided` says otherwise       |
| `failed`    | It will not happen. The hold is released, and the money can be spent |

Follow it with the webhooks `withdrawal.confirmed` and `withdrawal.failed`, or poll:

```ts
// polls every 2 seconds, for up to 10 minutes
const done = await mux.withdrawals.waitFor(payout.withdrawal_id);
if (done.status === 'confirmed') show(`Sent: ${done.tx_hash}`);
else show(`Not sent: ${done.error?.message}`);
```

On Testnet it took four to six seconds from request to confirmation. `submitted` can last longer: if something goes
wrong on the way, until the signature has expired and the outcome is certain, which is some minutes, or longer while
payouts are paused or the books do not match the chain. **Do not pay the customer some other way in the meantime.**

## What decides whether it is made

- The customer has that much **available**, fee included (`insufficient_funds`), and is active.
- Payouts are not paused (`withdrawals_paused`).
- The books were found equal to the chain, every event included; with a second RPC, if the operator has set one up
  (`RECONCILE_RPC_URL`). Until then it waits.
- The destination can receive it: it exists, and holds a trustline for the asset.
- It is within the limits that the chain enforces: per payment, and per rolling window.

## When it fails

`error.code` says why. The most common:

| Code                        | What to tell the customer                                                   |
| --------------------------- | --------------------------------------------------------------------------- |
| `destination_not_found`     | That account does not exist on this network                                 |
| `destination_no_trustline`  | That account does not hold this asset yet: add it in the wallet, then retry |
| `destination_requires_memo` | It is an exchange that needs a memo: use its `M...` address instead         |
| `transfer_limit_exceeded`   | Above the limit per payment: send less, in parts                            |
| `window_limit_exceeded`     | Above what can leave in this window: try later                              |

All codes are in the [API reference](api.md#pay-out). A failed payout leaves the money in the customer's balance;
they can fix the address and ask again, with a **new** idempotency key.

## Destinations

`G...` accounts, `M...` muxed accounts, `C...` contracts and `W...` muxed contracts. A payout carries no memo, so for an
exchange use the `M...` address it gives, or the exchange will not know whose money it is. An address of the same pool
is refused with `use_internal_transfer`: use a [transfer](transfers.md).

Payouts are final. Let customers confirm the address, or keep a list of the ones they used before.

## Fees

`fee` is optional, in the same asset, charged on top of `amount`, and taken only if the payout succeeds. It collects in
the books account `fees`; [Transfers](transfers.md#fees-you-collect) shows how to take it out.

## Limits and pausing

The limits live in the pool's contract, not in MuxLedger: even a stolen server cannot send more than the limit per
window. The owners change them ([Security](security.md)).

Staff can stop all payouts at once, in the dashboard or with the API:

```ts
await mux.withdrawals.pause({ reason: 'checking a report' });

const { withdrawals } = await mux.status();
await mux.withdrawals.resume(
  { since: withdrawals.since! },
  { idempotencyKey: `resume-${withdrawals.since}` },
);
```

`resume` takes the `since` of the pause it means, so that a pause that started in the meantime is not undone. Payouts
also stop by themselves when books and chain disagree, and then only a person resumes them.
