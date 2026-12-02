<!-- Copied from docs/guides/going-live.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Going live

MuxLedger is a beta on Testnet and **has not been audited**. Do not hold money that matters with it yet:
[Security](security.md#before-mainnet) lists what is left before Mainnet. When that is done, this is what to check in
your app.

## In your code

- Every call that changes something has an idempotency key **from your own data** (an order number, a request ID).
- Amounts are `bigint` or strings everywhere. Never JavaScript numbers.
- Every webhook is verified on the raw body, and each `id` is handled once.
- Balances are read from MuxLedger, not kept on your side.
- `failed` payouts are shown with their reason, and the balance is read again.
- A payout that is `pending` or `submitted` is never paid some other way.
- Somebody is told about `deposit.suspense`, `reconciliation.mismatch`, `outflow.unexpected` and `event.voided`.

## With your keys

- The API key, the webhook secret and the API's address live on your server, never in an app or a web page.
- Only the one server that makes payouts has the `withdraw` scope. Support tools get `read`, perhaps `write`.
- The step before a payout checks that it is really the customer: a password, a second factor, your own limits.
- Staff know how to stop all payouts ([Payouts](payouts.md#limits-and-pausing)), and somebody can reach a guardian.

## With your customers

- They see their `W...` address with the last characters in bold, and which assets you take.
- They are told that exchanges usually cannot pay a `W...` address, and that a payout to an exchange needs its `M...`
  address.
- They confirm a payout address before it is used. Payouts are final.

## Who has to trust whom

- **Customers trust the business.** It holds their money, as a bank or an exchange does. The chain proves what the pool
  holds, not whose it is.
- **The business trusts its owners:** as many of them as the threshold says can move everything.
- **Nobody has to trust the server with everything:** it can pay out up to the limits, and can be frozen.
- **The makers of this software hold no key and no money,** and cannot reach either.

**Holding other people's money is regulated in most countries.** Licences, identity checks, sanctions and taxes are the
business's to look after. MuxLedger does none of that for you.
