<!-- Copied from docs/architecture.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Architecture

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

```
                 Business backend                        Dashboard, pay page
                   |         ^                                   |
          REST API |         | signed webhooks                   | REST API
                   v         |                                   v
  +----------------------------------------------------------------------------+
  |  api            webhooks          ingestor     withdrawals     reconciler  |
  |   |                ^                 |              |               |      |
  |   +------------- Postgres: ledger, holds, outbox, cursors ----------+      |
  +--------------------------------------|--------------|---------------|------+
                                  events |       submit |       balance |
                                         v              v               v
                                   Stellar RPC     Relayer or      Stellar RPC
                                         |         fee account    (another one,
                                         |              |          ideally)
                                         v              v               v
                              +---------------------------------------------+
                              |  Pooled smart account (C...)                |
                              |  rule 0: admins, m of n    anything         |
                              |  rule n: operator key      transfer, capped |
                              +---------------------------------------------+
```

One binary (`apps/muxledger`) runs every service; `serve --only <service>` runs one. They
share only Postgres and can be restarted, killed or run twice at any time.

## Where money is, and who says so

There are two records of the same money.

- **The chain** knows how much the pool holds. It does not know about customers: the ID in a
  `W...` address is routing metadata that appears in the event of a transfer and nowhere
  else.
- **The ledger** knows how much of that belongs to whom.

Everything else follows from keeping the second equal to the first. The chain always wins:
when something moves that MuxLedger did not cause, the ledger follows and raises an alert.

## The ledger

Double entry, in integers of the asset's smallest unit. Every transaction has legs that sum
to zero. Account kinds, per asset:

| Account    | Holds                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------- |
| `customer` | What a customer owns. Never negative, not even counting holds.                                 |
| `suspense` | Money in the pool that nobody has been found for. Short of what was lost and nobody has borne. |
| `fees`     | Fees the business kept from payouts.                                                           |
| `world`    | The other side of every movement on the chain. Minus `world` is what the pool should hold.     |

| What happens                    | Debit          | Credit        | Reason       |
| ------------------------------- | -------------- | ------------- | ------------ |
| Deposit with a known ID         | world          | customer      | `deposit`    |
| Deposit without one             | world          | suspense      | `deposit`    |
| Suspense assigned               | suspense       | customer      | `assignment` |
| Transfer between customers      | customer       | customer      | `transfer`   |
| Payout seen on-chain            | customer       | world         | `withdrawal` |
| Its fee                         | customer       | fees          | `fee`        |
| Outflow we did not send         | suspense       | world         | `outflow`    |
| Balance when an asset is added  | world          | suspense      | `opening`    |
| Correction by an operator       | any but world  | any but world | `adjust`     |
| An event that never happened    | whoever had it | world         | `void`       |
| What was lost, when it is borne | customer, fees | suspense      | `repayment`  |

Postgres enforces this, not the application: triggers reject a transaction that does not
balance, any update or delete of an entry, and any direct write to a balance or a hold. An
available balance below zero violates a check constraint. `world` moves only for what came from the
chain; a deposit is credited once, to the customer whose ID its event has, and in full; a withdrawal is
only confirmed by an event on its terms; and nothing that says where money came from can be deleted. A
transaction is about one thing, and what happened has all of its entries when it is committed, or it is not
committed: leaving out two halves that cancel out would leave every total as it is. No column takes what is no
value, because a number that is `NaN` satisfies every comparison, nor a text that nobody has the memory to read.
Each service has a role of its own, and can write the entries that are its business, and of a new row only what is
for it to say: nonces, deposit addresses and the names of webhooks are for the database, which derives them.
`muxledger verify` derives everything again without relying on those triggers, in both
directions: every event, payout, transfer and fee has its entries, and every entry has its reason.

The entries of an account form a chain of hashes. Whoever changes one, with every right there is,
has to rewrite all that follow and the head with them, and a digest of all heads that is kept
somewhere else shows it.

A **hold** is part of a customer's balance that is promised to an open withdrawal. It is
derived from the withdrawal row by a trigger, so it cannot leak or be released twice.

A **loss** is what suspense is short of because of one event: money that left and was no payout, or what was spent of
a deposit that never came. It is borne by name (`repayment`), and as long as any of it is not, payouts that were
stopped go on only if somebody insists. That is one question. The other is who **owes** it: whoever spent what never
came, until they have paid it back themselves. Of their payouts that were open when that turned out, as many as it
takes hold it and are not made: first those that are least likely to be made all the same (never signed, then signed
in vain, then only said not to have been made, then signed), and of those the last that was asked for. That is found
out whenever a payout is looked at, because one that was signed may be made after all, and then another one holds it.
What they hold is taken back when they are cancelled, or when the deposit turns out to have been real, also
if somebody else has borne the loss meanwhile. They can be given that back.

## Deposits

Per tenant, in a loop:

1. Ask the RPC for events since the saved cursor: `transfer`, `mint`, `burn`, `clawback` of
   allow-listed tokens, to or from the pool.
2. Decode them strictly. An event of a listed token that cannot be decoded stops ingestion
   rather than being skipped.
3. In one database transaction: record each event, post its legs, write the webhook to the
   outbox, advance the cursor.

Either all of that happens or none of it. The event's position in the chain is a unique key,
so reading a ledger again changes nothing. Stellar ledgers do not reorganise, so one closed
ledger is final and there is no pending state.

When the saved cursor has left the RPC's window, the ingestor reads whole ledgers from
`BACKFILL_RPC_URL` and derives the same events, with the same IDs, until it is inside the
window again.

Tokens that are not listed are watched separately. They are counted, and the latest payments in each
are kept, so that a customer who sent the wrong asset can be helped without letting strangers fill the
database.

## Payouts

The rule everything follows: **once a signature exists, only the chain decides.**

```
 requested              signed                          seen on-chain
 +---------+  attempt  +-----------+  outflow event   +-----------+
 | pending | --------> | submitted | ---------------> | confirmed |
 +---------+           +-----------+                  +-----------+
    ^   |                    |
    |   |                    | expired, everything ingested,
    |   |                    | and the books match the chain
    |   +--> failed          |
    +------------------------+
```

(If the event never happened, because an RPC had made it up, somebody undoes it, and the payout is what it was
before: `submitted` if a signature is out, `pending` if not.)

1. `POST /v1/withdrawals` checks the available balance, places the hold and queues the
   payout, in one transaction.
2. The worker checks whatever can be checked without giving out a signature: on-chain limits,
   trustline, whether the destination exists, whether it asks for a memo (SEP-29). A payout that
   cannot work fails here, quickly and with a reason. Of several payout rules for a token, the
   first whose limits allow the payout is used. Nothing is signed while ingestion is behind,
   because what it has not seen yet may be a reason not to pay, nor before the books were
   **proven against the chain** (below) through everything the payout can be paid from, and within the last
   hundred ledgers: money that a wrong RPC made up, or gave to somebody else, is noticed before it can
   leave.
3. It builds `transfer(pool, destination, amount)` with the payout's nonce and an expiry a few
   minutes away, has the operator key sign it, and **commits the signed authorization** before
   anything leaves the process. A payout has one nonce, derived from its account and idempotency
   key (and a secret, because nonces are public), and every signature ever made for it uses that
   nonce.
4. It submits, through the Relayer or a fee account. The answer is a hint about when to look
   again, never about whether money moved.
5. The ingestor sees the outflow, finds the withdrawal by the nonce that its transaction
   spent (from its effects, not from what it carried), releases the hold and debits the customer, in
   one transaction.

If no outflow is seen, the same signed authorization is submitted again, whatever the answer to the
last try was: an answer can be wrong, lost, or from a node that is behind. That cannot pay twice,
because the chain spends a nonce once. A _new_ signature, or giving up and releasing
the hold, needs proof that the old one is dead:

- its expiry ledger has passed;
- every ledger up to it has been ingested;
- the books equalled the chain's balance at or after it;
- no unexplained outflow took the same amount to the same place;
- the chain itself says that the nonce was not spent. The RPC that balances are read from is asked,
  which should be another provider's than the one that serves events.

So an RPC that loses or hides events cannot cause a second payment. It freezes the payout. The chain
remembers a spent nonce for about a day (on Mainnet; on Testnet for an hour. It is a setting of the network, which is read). If MuxLedger was down for longer, nobody can be asked any
more, and the payout waits for a human (`withdrawal unpaid`).

And should all of that fail, because a database lost its last seconds or somebody started an old
backup: the second signature has the same nonce as the first, and the chain refuses it. It remembers the
nonce for a day. What was paid before that is among the events, and all but the last hundred ledgers of those
were compared with the chain before anything is signed.

That protects from paying twice, not from refunding what was paid. So a payout that this database does not
know to be signed fails only if the chain says that its nonce was not spent, the books were found right not
long before that, for the same reason, and no signature that was forgotten can still be valid. A database
that was restored or took over shows it (another cluster, timeline, database or table, or ingestion far
behind). A disk that was put back does not, so one in which nobody has read the chain for two minutes counts as one.
Whoever signs and whoever compares have to notice how far the chain is then, and giving up takes as long after that
as signatures live, and as RPCs can be behind.

## Reconciliation

Every few minutes, after every payout, and when something asks for it:

```
on_chain    = token.balance(pool)  as of ledger L
ledger      = -world               as of ledger L
```

Movements on the chain are stamped with their ledger, so the books can be evaluated at
exactly the ledger the balance was read at. There is no window in which a healthy system
reports a difference.

That the totals are equal does not say that the books are right. They stay equal if a deposit is credited
to the wrong customer, or if two events are made up that cancel out. So the reconciler also reads the
**events** up to L, from its own RPC, and compares each with the one that was booked: transaction, parties,
amount, ID, and the nonces that it spent, which say whose payout it was. What was compared is settled: the
database accepts no event for those ledgers any more. And what is booked in ledgers that have not come yet is
a difference at once.

A payout is signed only when both were found right at or after the last movement in the books at the moment
it was requested. Everything it can be paid from is in there.

A mismatch is stored, announced (`reconciliation.mismatch`) and pauses payouts, unless the tenant turned
that off. It also takes back every proof up to its ledger: until the books were found right at a later
one, nothing is signed, whoever resumes.

Agreement counts only if it is recent. A balance from a ledger long before the one that was ingested,
or from a chain that has not moved for two minutes, proves nothing, and an RPC that claims ledgers
which cannot have closed yet is not followed.

## Circuit breaker

A reconciliation mismatch or an unexpected outflow pauses a tenant's payouts; for the latter the database
sees to it, whoever books it. So can a human. While paused, nothing new is signed and nothing signed is
sent again. Deposits, transfers and reads continue. Only a human resumes, and only over what they have
seen: whoever resumes says which pause they mean. While the books are wrong, or while more is promised to
customers than there is, that takes the command line.

## Webhooks

Written to the outbox in the transaction that caused them, so a change and its webhook
cannot come apart. Delivered at least once, signed, retried with exponential backoff for 24
hours. One tenant's dead endpoint does not hold up another's.

## On-chain

Four small contracts, described in [contracts/README.md](https://bitbucket.org/crackedstudios/muxledger/src/main/contracts/README.md). The operator
key can do exactly one thing: `transfer` a listed token out of the pool, up to a limit per
transfer and a limit per rolling window, optionally to listed destinations only. Limits are
checked by the chain, so they hold when the server does not.

## Packages

| Path                                                       | What                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| `contracts/pooled-account`                                 | The smart account                                                         |
| `contracts/payout-policy`                                  | On-chain limits of the operator key                                       |
| `contracts/threshold-policy`, `contracts/ed25519-verifier` | OpenZeppelin's, deployed as they are                                      |
| `packages/stellar`                                         | `W...` codec, events, authorization, submission (Apache-2.0)              |
| `packages/ingestor`                                        | RPC poller, cursor, backfill; knows nothing about the ledger (Apache-2.0) |
| `packages/core`                                            | Ledger, posting rules, invariants, everything that touches Postgres       |
| `packages/withdrawals`                                     | Payout worker                                                             |
| `packages/reconciler`                                      | Books against chain                                                       |
| `packages/webhooks`                                        | Outbox dispatcher                                                         |
| `packages/api`                                             | REST server                                                               |
| `packages/sdk-js`                                          | Client for businesses                                                     |
| `apps/muxledger`                                           | Services and command line                                                 |
| `apps/dashboard`                                           | Admin UI and hosted pay page                                              |
| `deploy`                                                   | Docker Compose, migrations                                                |
