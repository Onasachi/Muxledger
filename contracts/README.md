# Contracts

Four small contracts on OpenZeppelin `stellar-accounts`. **Not audited.** One internal adversarial
review so far; its findings are fixed and each has a test.

| Contract            | What                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `pooled-account`    | One per business. Holds every customer's money. Also an end user's own account: then only their passkeys sign.                 |
| `payout-policy`     | On-chain limits of the operator key. Shared, no admin, not upgradable, stateless apart from what is keyed by account and rule. |
| `threshold-policy`  | OpenZeppelin's `simple_threshold`, for the admins. Shared.                                                                     |
| `ed25519-verifier`  | OpenZeppelin's ed25519 verifier. Shared.                                                                                       |
| `webauthn-verifier` | OpenZeppelin's WebAuthn verifier, for passkeys: only signatures made on the domain that a signer names. Shared.                |
| `fee-forwarder`     | Makes a call that an account approved and pays its network fee back, with one approval. Stateless, no admin. Shared.           |

## An account that only its owner controls

The same contract, deployed with the owner's passkeys as its admins (any one of them signs), and
no operator, no payout rule and no guardian: whoever deploys it, or pays its fees, has no say over
it. A passkey signer's key is its public key, the SHA-256 of the signing page's domain, and its
credential ID; `webauthn-verifier` refuses a signature that the passkey made for any other domain,
so no other website can have the owner sign. The owner adds a backup device with `add_signer`.
Tested in `pooled-account/src/test/self_custody.rs`, and on Testnet in
`test/integration/self-custody.test.ts`.

## Rules of a pooled account

| Rule                | Scope               | Signers  | Policy        |
| ------------------- | ------------------- | -------- | ------------- |
| 0                   | anything            | admins   | m of n        |
| 1..n, any per token | calls to that token | operator | payout policy |

OpenZeppelin's library lets the holders of rule 0 do anything, including things that lock the account
for good, with every customer's money in it. `pooled-account` takes those away:

- Rule 0 cannot be removed or expire, and always has the one policy it was deployed with. Its signers
  and its threshold can change; after every change that could matter the contract checks that the
  admins it lists can still reach the threshold, and refuses otherwise. Two admin operations that are
  each fine cannot add up to a lockout.
- Every other rule is about one Stellar asset (checked on-chain), has at least one signer and one
  policy, and keeps at least one policy. So nothing but rule 0 can ever act on the account itself, on a
  policy, or on anything else. To replace a payout policy, add the new one first.
- A signer cannot be an admin and an operator, nor can one key behind two verifiers.
- `upgrade` wants to see a contract that already runs the new code and answers like one of these.
- Any one **guardian** can `freeze`: from then on only the admins can act. Guardians can do nothing
  else, and only the admins can `unfreeze`. So stopping a thief does not wait for m people.

## Payout policy

Allows `transfer(from, to, amount)` on the rule's token and nothing else, provided that

- every signer of the rule has signed (a rule with policies leaves that check to them);
- `from` is the account itself, and `to` is not;
- `amount` is positive and at most `max_per_transfer`;
- together with what was sent in the last `window_seconds` it is at most `max_per_window`;
- `to` is on the list, if there is one. `M...` and `W...` destinations are compared by their base
  address.

The window is kept in 24 buckets, so cost does not grow with the number of payouts. It can refuse a
little early, by up to a bucket and a bit, and never allows too much.

Limits belong to a rule. **Limits of several rules for one token add up**, and a rule that is replaced
starts with nothing spent. Shortening the window and lengthening it again forgets what the short one
had already dropped. Only the admins can do any of this.

Errors are 4000 to 4010 (`PayoutPolicyError`) and 5000 to 5010 (`PooledAccountError`); the library's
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
are deployed once per network and deployer, and found again after that. Whoever deploys chooses the
code, so check it from another machine: `muxledger account show` compares the code of the account, its
policies and its verifiers with this build and says `UNKNOWN CODE` otherwise.

Contracts that nobody uses are archived, and brought back when used, at a price: about 19 XLM for the
shared ones and 41 XLM for the account at the rates of November 2026. `muxledger account extend` does
it in time; `doctor` says when.

## For auditors

Start with `payout-policy/src/lib.rs` (`enforce`) and `pooled-account/src/lib.rs`. What has to hold:

1. Without m admins, nothing but `transfer` of a listed token can leave the account.
2. With only the operator's key, at most `max_per_window` can leave under a rule in any true rolling
   window, however transfers are sized, timed, batched or nested.
3. Nobody can consume, reset or change an account's limits but the account.
4. No sequence of admin operations locks the account: as many of the admins it lists as its threshold
   asks for can always act.

| Property | Test                                                                                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1, 4     | `no_sequence_of_admin_operations_locks_the_account_or_frees_the_operator`: 40 random histories of every management call, each operation signed by whoever the admins are by then |
| 2        | `the_operator_never_exceeds_a_true_rolling_window`, `holds_for_any_window_length_and_phase`                                                                                      |
| 3        | `payout-policy/src/test.rs`                                                                                                                                                      |

`pooled-account/src/test.rs` runs real signatures through `__check_auth`, and shows in
`a_failed_auth_entry_stays_usable_until_it_expires` why MuxLedger does not release a hold when a
payout's transaction fails. `test/guards.rs` has the attacks.

Not proven: behaviour under host versions after 28 other than by the integration tests on Protocol 30;
`upgrade` beyond what those tests do.
