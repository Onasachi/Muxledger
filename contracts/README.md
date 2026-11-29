# Contracts

Four small contracts on OpenZeppelin `stellar-accounts`. **Not audited.**

| Contract           | What                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `pooled-account`   | One per business. Holds every customer's money.                                                                                |
| `payout-policy`    | On-chain limits of the operator key. Shared, stateless apart from what is keyed by account and rule, no admin, not upgradable. |
| `threshold-policy` | OpenZeppelin's `simple_threshold`, for the admins. Shared.                                                                     |
| `ed25519-verifier` | OpenZeppelin's ed25519 verifier. Shared.                                                                                       |

## Rules of a pooled account

| Rule                | Scope               | Signers  | Policy        |
| ------------------- | ------------------- | -------- | ------------- |
| 0                   | anything            | admins   | m of n        |
| 1..n, one per token | calls to that token | operator | payout policy |

What `pooled-account` adds to the library: a constructor that installs the rules with the
deployment, so that the account never exists unconfigured; rule 0 cannot be removed or expire; the
operator cannot be an admin as well; an `upgrade` that needs the admins.

## Payout policy

Allows `transfer(from, to, amount)` on the rule's token and nothing else, provided that

- every signer of the rule has signed (a rule with policies leaves that check to them);
- `from` is the account itself;
- `amount` is positive and at most `max_per_transfer`;
- together with what was sent in the last `window_seconds` it is at most `max_per_window`;
- `to` is on the list, if there is one. `M...` and `W...` destinations are compared by their base
  address.

The window is kept in 24 buckets, so cost does not grow with the number of payouts. It counts at
least `window_seconds` and at most one bucket more: it can refuse a little early, never allow too
much. Changing limits keeps what was already spent.

Errors are 4000 to 4010 (`PayoutPolicyError`) and 5000 to 5004 (`PooledAccountError`); the library's
own start at 3000.

## Building

```sh
cargo test --locked
stellar contract build --locked --out-dir artifacts     # Stellar CLI 25.2 or later
shasum -a 256 -c artifacts/SHA256SUMS                   # from inside artifacts/
```

Built with `soroban-sdk` 28.0.0 and `stellar-accounts` 0.8.0, rustc 1.94.1 and Stellar CLI 27.0.0, on
macOS. `stellar contract build` is required; plain `cargo build` is refused by `soroban-sdk`.

## Deploying

`muxledger account deploy`, see [self-hosting](../docs/self-hosting.md). The three shared contracts
are deployed once per network and deployer, and found again after that.

## For auditors

Start with `payout-policy/src/lib.rs` (`enforce`) and `pooled-account/src/lib.rs`. What has to hold:

1. Without m admins, nothing but `transfer` of a listed token can leave the account.
2. With only the operator's key, at most `max_per_window` of a token can leave in any window, however
   transfers are sized, timed, batched or nested.
3. Nobody can consume or reset an account's limits but the account.
4. No sequence of admin operations that keeps m admins able to sign can lock the account.

`pooled-account/src/test.rs` runs real signatures through `__check_auth`, and shows in
`a_failed_auth_entry_stays_usable_until_it_expires` why MuxLedger does not release a hold when a
payout's transaction fails.
