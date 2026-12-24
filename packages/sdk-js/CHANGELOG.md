# Changes

## Unreleased

Allowances: a customer with a passkey account lets your key take up to a limit, to one address, until they end it.
They approve it once on the signing page; a rule on their own account, under the shared payout policy, enforces it on
the network.

- `mux.allowances`: `create(accountId, { asset, amount, per_period?, period_seconds, destination, spender,
  valid_until?, return_url?, expires_in? })` (with the link to send the customer), `get(id)`, `list(accountId)`,
  `endLink(id, { return_url?, expires_in? })`.
- Types `Allowance`, `AllowanceStatus`, `EndLink`.
- Webhook types: `allowance.active`, `allowance.ended`, `allowance.declined`, `allowance.failed`, each with
  `{ allowance }`.

## 0.1.0-beta.4 (12 December 2026)

The code is on GitHub now: the package links to https://github.com/Onasachi/Muxledger. No change to the code.

## 0.1.0-beta.3 (4 December 2026)

The address to give each customer: their account, with their number at your business.

- `Account.deposit_address`, also in `account.ready`: `W...` for a passkey account, `M...` for a wallet. `null` until
  the account is made. What is paid there arrives in the customer's own account, and the deposit's `to_muxed_id` is
  the number.
- `Account.muxed_id`: that number, given when the account is asked for, and never changed.

## 0.1.0-beta.2 (3 December 2026)

Accounts that customers hold: each customer makes an account of their own on MuxLedger's signing page, with a passkey
or their Stellar wallet, and approves every payment out of it there.

- `mux.accounts`: `create` (the account, and the link to send the customer), `get`, `list`, `balances`, `deposits`,
  `setUpLink`, `deviceLink`.
- `mux.payments`: `create` (with the link to send the customer), `get`, `list`, `cancel`, `waitFor`.
- `mux.feeAccount`: `get`, and `setPaidBy('business' | 'customer')`: who pays the network fees of what customers pay.
- Webhook types: `account.ready`, `deposit.received`, `payment.confirmed`, `payment.failed`, `payment.declined`,
  `device.added`, `fees.low`.
- `status().tenant.account` is `string | null`: null for a business without a pooled account, as every business made
  from now on is. TypeScript code that took it for a string has to say what to do without one.
- `mux.customers`, `mux.transfers` and `mux.withdrawals` are for businesses with a pooled account, made before
  December 2026. The API answers others `409`, `no_pooled_account`.

## 0.1.0-beta.1 (2 December 2026)

The first version. For Testnet: MuxLedger has not been audited, and what is here may still change.
