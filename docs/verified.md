# Verified facts, and where the build departs from the plan

MuxLedger was built from a written plan, which marked some items as assumptions to verify and
listed open questions. This page records what was found, how, and what it changed. Section
numbers are the plan's. "Run" means observed on a local Protocol 30 network
(Stellar Core 30.0.0, RPC 30.0.1) by a test in this repository. "Read" means read in the
source or documentation of the version named.

Checked in November 2026. Anything outside this repository can change.

## Open questions

### 1. Building and parsing `W...` addresses

`@stellar/stellar-sdk` 17.4.0:

| Task                | Call                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ |
| Encode              | `encodeMuxedContractAddress(C, id)` with the ID as a decimal string                        |
| Decode              | `StrKey.decodeMuxedContract(W)`: 32 bytes of contract, then 8 bytes of ID, big-endian      |
| To an `ScVal`       | `new Address(W).toScVal()`                                                                 |
| From raw bytes only | `Address.muxedContract(bytes)`, which is what the plan guessed; it does not take `(C, id)` |

Round trips are tested for 0, 1, 2^53, 2^53+1, 2^63 and 2^64−1 and for random IDs
(`packages/stellar/src/address.test.ts`). The ID is a `bigint` everywhere in this code, and
a string in JSON. (Run)

### 2. OpenZeppelin policies

`stellar-accounts` 0.8.0 ships three: `simple_threshold`, `weighted_threshold` and
`spending_limit`. The admin rule uses `simple_threshold` unchanged. The operator rule needs
a custom policy, because `spending_limit` (Read):

- has no per-transfer cap;
- has no destination allow-list;
- keeps one history entry per transfer and stops paying at 815 entries per window;
- counts its window in ledgers. They close every five seconds or so today, and CAP-88 removed the floor of one
  second, so a limit "per 17,280 ledgers" becomes a larger limit per day whenever the network speeds up.

`contracts/payout-policy` replaces it: 24 time buckets, constant cost, a wall-clock window,
a per-transfer cap and an optional allow-list. One thing is easy to miss when writing a
policy: a rule that has policies hands signer validation over to them. A policy that does
not check signers lets anyone through. Ours checks, and a test proves it.

**`soroban-sdk` 30 and `stellar-accounts` 0.8.0 do not compile together.** OpenZeppelin's
crate is built against `soroban-sdk` 28. Both are pinned (`=28.0.0`, `=0.8.0`); contracts
built that way run on Protocol 30 (Run). Move both at once when OpenZeppelin does.

### 3. RPC retention and backfill

Stellar RPC keeps 120,960 ledgers by default, about 7 days; each provider chooses. Outside
the window `getEvents` fails with code -32600 and "startLedger must be within the ledger
range: X - Y", for ledgers that are too old _and_ for ledgers that do not exist yet, so the
two must be told apart by comparing with the range (Run).

For older ledgers the ingestor switches to `getLedgers` on an RPC with full history
(`BACKFILL_RPC_URL`) and derives the events from ledger metadata. Event IDs are
deterministic, so events read that way have the same IDs as from `getEvents`, and the
hand-over back to the live RPC cannot repeat or skip any (Run). This needs no additional
infrastructure, unlike Galexie or `wallet-backend`.

Details that matter in practice (Run):

- A page with fewer events than the limit is not the end. Only the cursor says how far the
  node has looked.
- A cursor at the last event of the ledger just before the window is refused although
  nothing is missing. The ingestor moves it to the window's start.
- RPC 30 no longer returns `inSuccessfulContractCall`; RPC only serves events of
  successful transactions.
- `ledgerClosedAt` has whole seconds. Milliseconds exist only in the ledger header, which
  only the backfill path reads. `closed_at` therefore has the best precision available, and
  nothing depends on ledgers being a second apart.

### 4. `mint` with a muxed destination

Yes, with a catch. `mint` carries `to_muxed_id` the same way (Run). But whether a deposit is
a `mint` or a `transfer` depends on who pays, not on what they call: when the issuer sends
its own asset with `transfer`, the Stellar Asset Contract emits `mint`. Likewise, a payout
to the issuer emits `burn`, which names neither the recipient nor the ID. Both are handled
and tested.

### 5. Wallets that can send to `W...`

See [wallets.md](wallets.md). In short: too early to rely on. The hosted pay page works with a
wallet that can read a transaction with a `W...` address in it, whether or not its own send screen accepts
one. (An earlier version of this page said any wallet that can sign a Soroban transaction. Those built on an SDK
from before Protocol 30 cannot read it.)

## Departures from the plan

### Safety

**Releasing the hold when a payout fails (6.4, step 6).** Unsafe as written. The signature
on a Soroban authorization stays valid until its expiry ledger whatever happened to the
transaction that carried it, and anyone who has seen it can still land it. Releasing the hold on
failure lets a customer spend the money and then land the old payout. A contract test
demonstrates it. Here a hold is released only when the signature has provably died (below).

**Matching payouts by transaction hash (6.4, step 4).** The same signed authorization can be
landed by someone else in a transaction whose hash we never saw; recipients can even do it
on purpose. Outflows are matched by the _nonce_ of the authorization, which the chain spends
exactly once. This also survives a lost `sendTransaction` answer, and the Relayer, which
wraps transactions in fee bumps.

Which nonce was spent is read from the transaction's _effects_ (the ledger entry the host creates
for it), never from its envelope. The host neither checks nor spends an authorization entry that
nothing asks for, so anyone can attach one that names somebody else's nonce. An earlier version
read the envelope and could be made to book one customer's payout as another's; a review found it,
and `wallet-backend` had it right all along.

**Paying out what was never there.** Not in the plan. A wrong or malicious RPC can invent a deposit,
and a limit of a day's payouts is a lot to lose before the next reconciliation. No payout is signed
until the books were found to equal the chain through everything it can be paid from.

**Comparing totals (6.5).** Not enough. An earlier version did only that, with a second RPC, and two
reviews broke it in ways that totals cannot show: an event dated in the future is in the balance and in
no comparison; a deposit that is said to be for somebody else leaves the total as it is. Now every event
is compared as well (Run, `test/db/liars.test.ts`, `test/integration/system.test.ts`).

**Recording the hash after submitting.** If the process dies in between, a payout is on its
way that the database does not know about. The signed authorization is committed _before_
anyone sees it, and at most one can be live per withdrawal (a unique index).

**"Look up the hash first" before a retry (6.4, step 6; section 8).** Not enough, for the
reason above. A second signature needs all of: the first has expired; every ledger in
which it was valid has been ingested; the books equalled the on-chain balance at or
after that ledger; no unexplained outflow fits; and its nonce has not been spent. The chain can be
asked that: the host keeps a ledger entry per spent nonce, until the signature has expired and for at
least `minTemporaryTTL` ledgers, which is a setting of the network that is read: 17,280 on Mainnet, about a day, and 720
on Testnet, an hour (Run, and read in `soroban-env-host` 30; the settings on 1 December 2026). So an RPC that
silently drops an event cannot cause a double payment. It freezes the payout instead.

**One nonce per payout, not per signature.** Not in the plan. A second signature that should not
exist is refused by the chain (Run). Two databases that do not know of each other, such as a failed
primary and a replica that missed its last seconds, derive the same nonce from the same request.

**Restoring a backup.** Not in the plan. A backup lists payouts as pending that were paid after it
was taken. Nothing is signed while ingestion is behind, and when it catches up, those payouts are
recognised by their nonces and settle. Payouts that the backup has never heard of trip the breaker,
and when the business repeats them with their keys it is told that they were made, and where
(`test/integration/restore.test.ts`). If the backup is older than what the chain remembers, a nonce protects
nothing any more. One RPC that leaves out a payout would have it made again: a review did that on a local
network, against an earlier version (Run). So nothing is signed before the events up to the last hundred
ledgers were compared with another RPC, and the last hundred the chain remembers
(`test/integration/old-backup.test.ts`).

**Refunding what was paid.** Not in the plan. A replica that takes over may list a payout as not signed
although it was. Signing it again is harmless, because of the nonce. Giving up on it is not, and the reason to
give up can be the payout itself: the recipient closed the trustline as soon as they were paid, or the limit
was used up by it. A payout fails only if the chain says that its nonce was not spent, the events were
compared with another RPC lately, and no signature that was forgotten can be valid any more, counted from
the furthest that anybody had seen the chain, and then some. A promotion starts a new timeline of
Postgres, so it is noticed (Run, with a standby of Postgres 17).

**Undoing what never happened.** Not in the plan, which has no way to take back what an RPC got wrong.
Undoing a deposit that was spent leaves a debt, not a second credit when it turns out to have been real after
all. Undoing a payout opens it again. An earlier version put its amount into suspense, where it made up for
what was missing, so that a reviewer could have invented money paid out with every check satisfied.

**Sequential deposit IDs (6.1).** Kept, with a random tail: customer 1482 gets 1482 followed by nine
random digits. A plain sequence in a database that was restored, or on a replica that took over,
issues the numbers it has forgotten a second time, and then the money of one customer is credited to
another, correctly signed, reconciled, and unnoticed.

**Ingest only transfers _to_ the pool (6.2).** All outflows are ingested too. One that
MuxLedger did not send debits suspense, trips the breaker and sends `outflow.unexpected`.
That is how a stolen operator key is noticed.

**Reconciliation formula (6.5).** Comparing the balance now with the books now is a race: it
reports a mismatch whenever a deposit has closed but is not ingested yet, and the sign of the
in-flight term is easy to get wrong. Movements on the chain are stamped with their ledger,
and both sides are compared as of the same ledger. There is no in-flight term at all.

### Schema

| Plan                                              | Here                                                                                           | Why                                                                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `UNIQUE (tx_hash, event_index)`                   | `(tenant_id, tx_hash, op_index, event_index, direction)`                                       | A payment from one tenant to another is one event for both. The plan's constraint would drop the second tenant's deposit. |
| `UNIQUE (tenant_id, asset_id, kind, customer_id)` | `NULLS NOT DISTINCT` added                                                                     | `customer_id` is null for system accounts, and nulls are distinct by default, so two `suspense` accounts could exist.     |
| `balance` is a cache                              | Still, but only triggers can change it                                                         | A cache that the application updates drifts sooner or later.                                                              |
| not in the plan                                   | a hash per entry, and a head per account                                                       | Append-only by trigger does not stop whoever can switch triggers off.                                                     |
| Append-only by convention                         | By trigger                                                                                     | `UPDATE`, `DELETE` and `TRUNCATE` on entries fail.                                                                        |
| Transactions balance                              | And are about one thing, all of it                                                             | Two halves that were left out can cancel out: a payout without a debit, and a deposit without a credit.                   |
| One user for everything                           | A role per service                                                                             | Whoever takes over the service that reads the chain must not be able to write the proof that payouts wait for.            |
| `NUMERIC`                                         | And checks that it is a number                                                                 | `NaN` is larger than everything, so a payout of it switched off the check that nobody spends more than they have.         |
| `ledger_entries`                                  | plus `ledger_seq`, `balance_after`                                                             | Needed to evaluate the books at a ledger.                                                                                 |
| `withdrawals.tx_hash`                             | plus `withdrawal_attempts`                                                                     | See above.                                                                                                                |
| not in the plan                                   | `api_keys`, `idempotency_keys`, `reconciliations`, `transfers`, `audit_log`, `unlisted_tokens` | Required by sections 6, 7 and 9, but had no table.                                                                        |

Also: adding an asset books what the pool already holds as an opening balance (to suspense)
and rewinds ingestion to that ledger, because nobody was watching that token before. Deposits
of a disabled asset go to suspense rather than being ignored, because the money is in the
pool either way. Events of tokens that are not listed are counted per token, and the latest 20 of each
are stored, because anyone can mint a worthless token and send it ten million times.

### Contracts

- The admin rule (rule 0) cannot be removed, given an expiry, or have its policy removed or replaced,
  and as many of its admins as its threshold asks for can act after every change. OpenZeppelin allows
  all of it and documents that some of it locks the account, here with every customer's money in it.
  An earlier version forbade only the first two; a review locked it in three other ways, one of them by
  two admin operations that were each fine.
- Every other rule is about one Stellar asset and has a policy, always.
- Any one guardian can freeze the account. Not in the plan, where stopping a thief takes m admins.
- The operator key cannot also be an admin key.
- The constructor installs the rules, so the account never exists unconfigured.

### Stack

| Plan               | Here                                     | Why                                                                         |
| ------------------ | ---------------------------------------- | --------------------------------------------------------------------------- |
| Node 20+           | Node 22.12+ (images use 24)              | `@stellar/stellar-sdk` 17 requires it.                                      |
| `soroban-sdk` 30.x | 28.0.0                                   | Above. Built with `stellar contract build`; plain `cargo build` is refused. |
| Relayer            | Relayer 1.10+ with Channels plugin 0.21+ | Older versions cannot parse Protocol 30 transactions.                       |
| not in the plan    | `packages/withdrawals`, `apps/muxledger` | The withdrawal service, and the one binary that runs everything.            |

### The Relayer

Tested end to end with OpenZeppelin Relayer 1.10.0 and Channels plugin 0.21.1, with a local
network that uses the Testnet passphrase (the plugin knows only Testnet and Mainnet).

- With `skipWait`, the plugin cannot tell when a transaction is final and keeps its channel
  account locked for about a minute. MuxLedger waits for the answer instead, so a channel is
  busy for about one ledger per payout.
- When all channels are busy it answers `POOL_CAPACITY`. Such attempts do not count towards
  the limit on attempts: an overloaded Relayer delays payouts but does not fail them.

## Sources

- [Bell, Protocol 30 upgrade guide](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide)
- [CAP-84: muxed contract addresses](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md)
- [`getEvents`](https://developers.stellar.org/docs/data/rpc/api-reference/methods/getEvents)
- [OpenZeppelin smart accounts](https://docs.openzeppelin.com/stellar-contracts/accounts/smart-account)
- [OpenZeppelin Relayer, Channels plugin](https://docs.openzeppelin.com/relayer/plugins/channels)
- [`js-stellar-sdk` pull request 1811](https://github.com/stellar/js-stellar-sdk/pull/1811)
