# MuxLedger

Virtual accounts for Stellar smart accounts. One pooled smart account, one `W...` deposit address per
customer, and a ledger that knows whose money is whose. Self-hosted: the business owns the account
and the keys.

> **Not audited, and not run on Mainnet yet.** Verified on a local Protocol 30 network, and on Testnet. See
> [what was tested](docs/testing.md) and [what is left before Mainnet](docs/security.md#before-mainnet).

Protocol 30 added muxed contract addresses: a contract address plus a 64-bit ID. The network puts the
ID into the event of a transfer and then forgets it; balances belong to the contract. Everything else
is left to whoever pools funds: allocating IDs, watching events, keeping books, reconciling, paying
out. That is what this does.

- **Deposits** to a customer's address are credited within a second or so of the ledger closing.
- **Transfers** between customers are instant and free.
- **Payouts** to any `G`, `M`, `C` or `W` address, under limits enforced on-chain. A stolen server can
  spend up to the limit in each window, and any one guardian can freeze the account.
- **Reconciliation** of books against chain, as of the same ledger: totals, and every event against what a
  second RPC says. Nothing is paid out before both were found to match, and a mismatch stops payouts.
- **Webhooks**, signed and retried. A dashboard. A hosted pay page for wallets that do not know
  `W...` yet.

## Try it

Docker, Node 24 (22.12 or later works) and pnpm. Nothing leaves your machine.

```sh
pnpm install
pnpm build:ts
pnpm dev:up      # Postgres, Vault, and a Stellar network of your own on Protocol 30
pnpm demo        # a business with customers, deposits and payouts; prints an API key
```

Then, for the dashboard, with the API key from the demo to sign in:

```sh
MUXLEDGER_API_URL=http://127.0.0.1:8090 STELLAR_RPC_URL=http://localhost:8000/rpc \
DASHBOARD_SECRET=$(openssl rand -hex 32) DASHBOARD_INSECURE_COOKIE=true \
  pnpm --filter @muxledger/dashboard dev
```

## Using it

```ts
import { MuxLedger } from '@muxledger/sdk';

const mux = new MuxLedger({ baseUrl, apiKey });
const customer = await mux.customers.create({ external_ref: 'user_8841' });
customer.address_w; // WDOROGOU...  pay this

await mux.withdrawals.create(
  { customer_id: customer.customer_id, asset: 'USDC', amount: 250_000_000n, destination: 'G...' },
  { idempotencyKey: 'payout-9920' },
);
```

## Documentation

|                                      |                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------- |
| [Architecture](docs/architecture.md) | How it works, and why payouts cannot happen twice                      |
| [API](docs/api.md)                   | Endpoints, errors, webhooks                                            |
| [Self-hosting](docs/self-hosting.md) | From nothing to a running business                                     |
| [On one server](docs/vps.md)         | The same on one virtual server, with HTTPS                             |
| [On Render](docs/render.md)          | Testnet, without a server of one's own                                 |
| [On Vercel](docs/vercel.md)          | The dashboard, if it is to be somewhere else                           |
| [Publishing](docs/publishing.md)     | The SDK, on npm                                                        |
| [Operations](docs/operations.md)     | Alerts and runbooks                                                    |
| [Security](docs/security.md)         | Who can do what, limits, checklist for Mainnet                         |
| [Testing](docs/testing.md)           | What is tested and how to run it                                       |
| [Wallets](docs/wallets.md)           | Who can pay a `W...` address                                           |
| [Verified](docs/verified.md)         | What was verified about Protocol 30 and its tools, and what it changed |
| [Contracts](contracts/README.md)     | The smart account and its policies                                     |

## Layout

```
contracts/            pooled smart account and policies (Rust, OpenZeppelin)
packages/
  stellar/            W... codec, events, authorization, submission      Apache-2.0
  ingestor/           RPC poller, cursor, backfill                       Apache-2.0
  core/               ledger, posting rules, invariants
  withdrawals/        payout worker
  reconciler/         books against chain
  webhooks/           outbox dispatcher
  api/                REST server
  sdk-js/             client for businesses
apps/
  muxledger/          the services and the command line
  dashboard/          admin UI and hosted pay page
deploy/               Docker Compose, migrations
test/                 database, integration, chaos and soak tests
docs/
```

## Licence

[MIT](LICENSE), but for `packages/stellar` and `packages/ingestor`, which are Apache-2.0.
