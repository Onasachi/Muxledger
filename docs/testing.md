# Testing

```sh
pnpm install --frozen-lockfile
pnpm dev:up          # Postgres, Stellar (Protocol 30, local) and Vault, in Docker
pnpm build:contracts # only after changing contracts; the artifacts are committed
pnpm test:all
```

| Command                 | Needs             | What                                                                      |
| ----------------------- | ----------------- | ------------------------------------------------------------------------- |
| `pnpm test`             | nothing           | Unit tests                                                                |
| `pnpm test:db`          | Postgres          | Ledger, API, lies, failovers, and the model test                          |
| `pnpm test:integration` | everything        | Real contracts and transactions on a local network                        |
| `pnpm test:contracts`   | Rust              | Contract tests                                                            |
| `pnpm soak`             | Postgres, Stellar | 10,000 deposits, 1,000 customers, 100 payouts, with a check of everything |
| `pnpm demo`             | everything        | A running system with data in it, for looking around                      |

`pnpm lint` and `pnpm typecheck` as well.

## What is covered

**The model test** (`test/db/model.test.ts`) is the one to trust most. It runs a small model of the
chain beside the real books, does random things to both (deposits, transfers, payouts,
signatures that land at any time until they expire, several in one transaction, clawbacks, crashes in
the middle of a batch, repeated delivery, operators giving up) and checks after every step that they
agree and that nothing was paid twice. Destinations and amounts are few, so that payouts look like each
other. A second property has an RPC that loses payouts, and sometimes a deposit of the same amount, so
that the balances agree: nothing may be paid twice or refunded after it was paid, and reading the
lost ledgers again must repair everything. Others have an RPC that invents deposits, or gives them to
somebody else: nothing may be paid out of them, and it must be noticed, also if the total is right. The
test fails if its random histories did not contain enough of what it is about. `MODEL_RUNS=2000 pnpm
test:db` for a long one.

**Lies** (`liars.test.ts`). The real ingestor, reconciler and payout worker, against two RPCs that
disagree: one invents events (at the tip, in the past, in the future, in a ledger that it never finishes),
gives deposits to somebody else, makes up two that cancel out, or leaves some out. Nothing may be signed on
the strength of that, and somebody has to be told. Then the database roles of the services, in the hands of
whoever took one over, trying what they should not.

**Takeovers** (`takeover.test.ts`). Whoever took over the ingestor or the API has its role in the database,
and the other services and the second RPC are honest: entries that are left out so that totals stay as they
are, events that are planted, hidden in the future, or said to have moved nothing. Nothing may be paid, and
whatever can be planted can be undone. Texts, numbers, times, names and settings that nobody could live with are
among it.

**Failovers** (`failover.test.ts`). A database that has forgotten a signature: a payout that was made, or
still can be, must not be refunded, also if it was a disk that was put back, which does not show, and an RPC
says only by and by how far the chain is. And one that is older than what the chain remembers, with an RPC that
leaves out what was paid since: it must not be paid again either.

**Corrections** (`corrections.test.ts`): what operators undo, and what that leaves behind. **Ways out**
(`ways-out.test.ts`): whatever an RPC got wrong, in whatever order the commands are used, they have to lead
back to books that are right, and nobody is credited twice. **Chaos** (`chaos.test.ts`): random lies, an
operator who corrects things at random, rightly or wrongly, payouts that land together, and a chain that
forgets. `verify` has to be content all the time, nothing may be paid twice, or given back after it was paid,
in the end there has to be a way back, and no payout may be stuck. `CHAOS_RUNS=300` for a long one.
**Thieves** (`thieves.test.ts`): an RPC that lies in their interest, and an operator who follows the runbook to
the letter, or is too quick. They must not get more than they brought, and everybody else must have what is theirs in
the end. **Losses** (`losses.test.ts`): who bears what was lost, that nobody does twice, and that nothing is paid
out because of it. **Commands**
(`commands.test.ts`): the same commands as they are run, with one RPC that lies, one that does not, and an
archive. **Crowd** (`crowd.test.ts`): everybody at once. Nobody may be in anybody's way for good. **Restores**
(`restores.test.ts`): backups and disks are put back at random while the chain goes on and forgets.

**Legitimate** (`legitimate.test.ts`): what happens on a chain, with the rights that each service has.
Nothing may be refused.

**Verify** (`verify.test.ts`): with the triggers out of the way, `verify` has to find what they would have
refused, and whatever was changed about an entry.

**Roles.** The database tests run as the role of the command line, the API tests as the API's, and the
integration tests run each service as its own. What a role may not do is tested table by table.

**Upgrade** (`upgrade.test.ts`): a database from before, with money and payouts in every state, and one with
entries from before they had an order, through all migrations.

**The whole system** (`test/integration/system.test.ts`), each on a real network, and each followed by a
reconciliation: front-running, authorizations that ride along without being used, lost answers, a
worker that dies after signing, payouts that never land, or land while believed dead, an RPC that is
down, repeats itself, loses events, invents them or gives them to somebody else, an outage longer than the
event window, killing the ingestor repeatedly, webhooks down, clawback, a stolen operator key.

**The chain** (`stellar.test.ts`): every claim about Protocol 30 that the code relies on, among them
that a nonce is spent once, however often it is signed, and that a ledger which somebody has made
hard to read is read.

**Restore** (`restore.test.ts`): an old backup without a customer and a payout that were made since,
everything started at once, and then the runbook. `old-backup.test.ts` waits until the chain has forgotten
the nonce of the payout as well, which takes a quarter of an hour on a local network: `TEST_OLD_BACKUP=1`.

**Command line** (`cli.test.ts`): everything from an empty database to a moved threshold, with
intents that were tampered with.

**Vault** (`vault.test.ts`): a payout signed by a real Vault.

**Contracts** (`cargo test`): attacks, and two properties over random histories; see
[contracts/README.md](../contracts/README.md).

## Breaking it on purpose

Tests that pass prove little until they have been seen to fail. The core, the reconciler, the payout worker
and the rules of the database were broken in 229 places, one at a time (a check left out, a comparison off
by one, a wrong account, a trigger that looks away), and the tests run against each. The first time, 28 of
these went unnoticed. There are tests for them now, but for one: that a promoted replica counts as another
database was tried by hand, with a real one. Looking into them turned up bugs that were not among them.

What has changed since was broken in the same way. Of the last round, 114 places: 7 went unnoticed at first. Six
of those have tests now, and the seventh makes no difference to anything that can happen.

Earlier versions of this page claimed more than was true: the first model test paid out about three
times in sixty random histories, so most of what it was said to prove, it had hardly tried.

## Large

100,000 customers, 400,000 deposits, 800,000 entries, 200,000 reconciliations in one database, on a
laptop, with Postgres in a virtual machine (about a millisecond per round trip):

| What                                      |            |
| ----------------------------------------- | ---------- |
| Lists, searches, lookups, leases, status  | up to 4 ms |
| A transfer, a payout request              | 17 ms      |
| A deposit, in a batch of 200              | 2.5 ms     |
| The proof that a payout waits for         | 4–17 ms    |
| Comparing 1,000 new events with the chain | 7 ms       |
| Comparing 400,000 at once                 | 3 s        |
| A reconciliation for the record           | 30–60 ms   |
| A digest of the books                     | 4 s        |
| `verify`                                  | 34 s       |

The first try took 800 ms per deposit, because one lookup read the accounts of all customers. A later one,
with more checks in the database, became slower with every deposit, because plans that were made when
tables were empty were kept. Tests count the rows that operations read since then.

## The Relayer

`test/integration/relayer.test.ts` runs when `TEST_RELAYER_URL` is set. The Channels plugin knows the
Testnet and Mainnet passphrases only, so it needs a local network that uses the Testnet one:

```sh
docker run -d --name stellar-t -p 8001:8000 -e NETWORK_PASSPHRASE="Test SDF Network ; September 2015" \
  stellar/quickstart:latest --local --enable rpc,horizon --limits testnet
```

Run OpenZeppelin Relayer against it with the Channels plugin and two funded channel accounts, then:

```sh
TEST_RPC_URL=http://localhost:8001/rpc \
TEST_NETWORK_PASSPHRASE="Test SDF Network ; September 2015" \
TEST_RELAYER_URL=http://localhost:18090 TEST_RELAYER_API_KEY=... \
  pnpm test:integration relayer
```

## Soak on Testnet

```sh
RPC_URL=https://soroban-testnet.stellar.org FRIENDBOT_URL=https://friendbot.stellar.org \
NETWORK_PASSPHRASE="Test SDF Network ; September 2015" pnpm soak
```

Uses throwaway accounts that Friendbot funds. Public endpoints limit their callers, so expect it to
take a while, or use your own RPC. `DEPOSITS=300 CUSTOMERS=50 SENDERS=10 PAYOUTS=20` is kind to them.

On 30 November 2026, `pnpm soak` on a local network: 10,000 deposits, 1,000 customers, 100 payouts. No customer had a
wrong balance, and no mismatch was found. The tests poll every 200 ms, not every second.

On 30 November 2026, on Testnet: deployed with the command line, read back through another provider's RPC,
`doctor` content, a deposit to a customer's `W...` address, a payout, and books that were found to match the
chain through that other provider. Then a soak of 300 deposits and 20 payouts: no customer with a wrong
balance, no mismatch, credited 1.4 seconds after the ledger closed (median; 4.6 at most).

## Not covered

- AWS KMS against AWS. The client is tested against a fake; `doctor` signs with the real key.
- Mainnet.
- A human with each wallet in [wallets.md](wallets.md).
