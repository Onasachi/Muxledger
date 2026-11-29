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
| `pnpm test:db`          | Postgres          | Ledger, API, and the model test                                           |
| `pnpm test:integration` | everything        | Real contracts and transactions on a local network                        |
| `pnpm test:contracts`   | Rust              | Contract tests                                                            |
| `pnpm soak`             | Postgres, Stellar | 10,000 deposits, 1,000 customers, 100 payouts, with a check of everything |
| `pnpm demo`             | everything        | A running system with data in it, for looking around                      |

`pnpm lint` and `pnpm typecheck` as well.

## What is covered

**The model test** (`test/db/model.test.ts`) is the one to trust most. It runs a small model of the
chain beside the real books, does random things to both (deposits, transfers, payouts,
signatures that land at any time until they expire, clawbacks, crashes in the middle of a batch,
repeated delivery, operators giving up) and checks after every step that they agree and
that nothing was paid twice. A second property has an RPC that loses payouts: nothing may be paid
twice or refunded after it was paid, and reading the lost ledgers again must repair everything.
`MODEL_RUNS=2000 pnpm test:db` for a long one.

It was checked against deliberate bugs, among them the original plan's rule for releasing holds. Each
was found.

**Chaos** (`test/integration/system.test.ts`), each on a real network, and each followed by a
reconciliation: front-running, lost answers, a worker that dies after signing, payouts that never
land, or land while believed dead, an RPC that is down, repeats itself, or loses events, an
outage longer than the event window, killing the ingestor repeatedly, webhooks down, clawback, a
stolen operator key.

**Restore** (`restore.test.ts`): an old backup with a payout that was made since, everything started
at once, and then the runbook.

**Command line** (`cli.test.ts`): everything from an empty database to a moved threshold, with
intents that were tampered with.

**Vault** (`vault.test.ts`): a payout signed by a real Vault.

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
take a while, or use your own RPC.

## Not covered

- AWS KMS against AWS. The client is tested against a fake; `doctor` signs with the real key.
- Mainnet.
- A human with each wallet in [wallets.md](wallets.md).
