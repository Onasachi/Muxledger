# Self-hosting

## What you need

- Docker with Compose, on one machine to begin with.
- A Stellar RPC. Accounts that customers hold run on test networks only, for now.
- A domain of its own for the signing page, with HTTPS: `https://sign.example.com`. Customers' passkeys belong to
  it, so it never changes once a customer has used it.
- A funded Stellar account for the sponsor key, which deploys the contracts that accounts use and keeps them from
  being archived. On Testnet, friendbot funds it.

A business with a pooled account, made before December 2026, needs more: see
[A business with a pooled account](#a-business-with-a-pooled-account-retired).

Try everything on Testnet first. From an empty server to a running one with HTTPS, in short:
[On one server](vps.md). Without a server of one's own: [On Render](render.md).

## 1. Configure

```sh
sh deploy/setup.sh
```

This writes `deploy/.env` with fresh secrets; set the network and what else you need. Back up
`MUXLEDGER_ENCRYPTION_KEY` separately from the database: without it, webhook secrets cannot be read and
have to be set again. For the signing page and its service, set `SIGN_TOKEN`, `SIGN_SPONSOR_SECRET_KEY`,
`SIGN_SEAL_KEY` and `SIGNING_PAGE_URL` as [Accounts customers hold](self-custody.md#run-it) says, and back up
`SIGN_SEAL_KEY` apart from the database too: it seals the keys of the fee accounts.

Every variable can be given as `NAME_FILE=/path` instead, for Docker or Kubernetes secrets.

## 2. Start

```sh
docker compose -f deploy/docker-compose.yml --profile sign up -d --build
alias muxledger='docker compose -f deploy/docker-compose.yml run --rm cli'
muxledger doctor
```

`migrate` runs first; the rest starts when it is done. The database remembers which network it
belongs to and refuses any other.

Each service gets what it needs and no more:

| Service       | Database                                                                            | Secrets                                    | Reaches                   |
| ------------- | ----------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------- |
| `migrate`     | Owns the tables                                                                     |                                            | Postgres                  |
| `api`         | Customers, transfers, payout requests. No proofs, keys or settings.                 | None                                       | Postgres                  |
| `ingestor`    | Books what came from the chain, and nothing else. No proofs, no payout requests.    | None                                       | Postgres, RPC             |
| `reconciler`  | Writes the proofs that payouts wait for, and no entries. Looks at the chain itself. | None                                       | Postgres, RPC             |
| `withdrawals` | Payouts and their signatures. No entries, no proofs.                                | Operator key or access to it, fee accounts | Postgres, RPC, Vault, KMS |
| `webhooks`    | Webhooks, and nothing else                                                          | `MUXLEDGER_ENCRYPTION_KEY`                 | Postgres, the internet    |
| `cli`         | All of this together, and settings                                                  | What the commands need                     | Postgres, RPC             |
| `dashboard`   | None                                                                                | `DASHBOARD_SECRET`                         | `api`                     |
| `pay`         | None                                                                                | None                                       | `api`, RPC                |
| `sign`        | What customers did on the signing page: their accounts, devices and payments        | `SIGN_SPONSOR_SECRET_KEY`, `SIGN_SEAL_KEY` | Postgres, RPC             |
| `sign-page`   | None                                                                                | `SIGN_TOKEN`                               | `sign`                    |

Postgres has no way out of its network. No service can change or remove an entry of the ledger, or
switch off the triggers that keep it: it does not have the rights. Whoever takes over the one that reads
the chain can invent deposits, but the reconciler compares every event with what it reads itself, and
nothing is paid before. So give the two different providers: `STELLAR_RPC_URL` and `RECONCILE_RPC_URL`.

## 3. Create a business

```sh
muxledger tenant create --name "Acme"
muxledger asset add Acme native
muxledger asset add Acme USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
muxledger key create Acme --name backend --scopes read,write
muxledger webhook set Acme --url https://acme.example/hooks/muxledger
muxledger doctor
```

That is the USDC of Testnet. The API key and the webhook secret are shown once. Within a minute, the signing service
makes the business's fee account, which pays the network fees of what its customers do: `GET /v1/fee-account` says
its address. On Testnet it gets 10,000 XLM by itself; elsewhere, send it XLM. Its customers make their own accounts
on the signing page: [Accounts customers hold](self-custody.md).

## 4. Put something in front

API and dashboard listen on loopback. Terminate TLS in a reverse proxy:

```
api.muxledger.internal {
    reverse_proxy 127.0.0.1:8080
}
muxledger.internal {
    reverse_proxy 127.0.0.1:3000
}
```

The proxy must pass the original `Host` header, as Caddy does (nginx: `proxy_set_header Host
$host`); the dashboard refuses forms whose `Origin` is another host. Set `TRUST_PROXY=1` (one proxy), so that
rate limits see the caller's address. The session cookie requires https;
`DASHBOARD_INSECURE_COOKIE=true` is for trying things out on your own machine. People sign in to the
dashboard with an API key, and can do what its scopes allow.

Expose nothing to the internet that does not have to be. The signing page is for customers: it runs on its own,
on its own domain (`SIGNING_PAGE_URL`), served by `sign-page` on `SIGN_PAGE_BIND`. The pay page of pooled accounts
runs on its own as well: `docker compose -f deploy/docker-compose.yml --profile pay up -d`, with `PUBLIC_PAY=true`,
on `PAY_BIND`. Limit its rate in the proxy: every payment costs a few calls to your RPC.

## 5. Try it

```sh
curl -s http://127.0.0.1:8080/v1/accounts \
  -H "authorization: Bearer $KEY" -H 'idempotency-key: first' \
  -H 'content-type: application/json' -d '{"external_ref":"user_1"}'
```

Open the `set_up.url` in the answer, and make the account with a passkey. Then pay its address. On Testnet, with
the Stellar CLI:

```sh
stellar contract invoke --network testnet --source alice --id <token contract> -- \
  transfer --from alice --to C... --amount 10000000
```

## Running more than one

Every service can run twice. One ingestor works and the others stand by; workers share the queue.
The API is stateless, apart from its rate limits, which each process counts for itself. Postgres is the
one thing that must not fail: use replication, and synchronous commit. A promoted replica that lost
transactions has forgotten something; see [operations.md](operations.md#the-database-was-restored).

Connect to Postgres directly, not through a pooler that shares sessions between transactions: locks
and notifications belong to a session. Each process needs up to `DATABASE_POOL_SIZE` connections, and a
handful more for those.

## A business with a pooled account (retired)

Before December 2026, a business kept its customers' money in a pooled account of its own
([Pooled accounts](pooled.md)). To keep running one, or to make one again after a database was lost
([operations.md](operations.md#the-database-was-restored)), it needs, besides the above: an operator key in AWS KMS
(spec `ECC_NIST_EDWARDS25519`) or in Vault/OpenBao transit (type `ed25519`); the public keys of its admins (`G...`),
at least two, better three, whose secret keys stay with them; and something that pays the fees of payouts: a funded
account, or an OpenZeppelin Relayer. For Mainnet, accounts at two RPC providers.

### Create the operator key

In Vault or OpenBao:

```sh
vault secrets enable transit
vault write transit/keys/muxledger-operator type=ed25519
```

or in AWS KMS:

```sh
aws kms create-key --key-spec ECC_NIST_EDWARDS25519 --key-usage SIGN_VERIFY
```

Put the credentials into `deploy/.env` and ask for its address:

```sh
muxledger operator show vault:transit/muxledger-operator     # or aws-kms:<key id>
```

| Reference                 |                                                                                                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault:<mount>/<key>`     | Needs `VAULT_ADDR`, `VAULT_TOKEN`. Policy: `update` on `<mount>/sign/<key>`, `read` on `<mount>/keys/<key>`. `@2` at the end pins a version; otherwise it is the latest when a service starts. |
| `aws-kms:<key id or ARN>` | Default AWS credential chain. Permissions: `kms:GetPublicKey`, `kms:Sign`.                                                                                                                     |
| `local:<ENV_VAR>`         | A seed in the environment. Development only; refused on Mainnet.                                                                                                                               |

### Deploy the pooled account

```sh
muxledger account deploy \
  --admin GADMIN1... --admin GADMIN2... --admin GADMIN3... --threshold 2 \
  --operator GOPERATOR... --guardian GONCALL... \
  --payout USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN=10000000000/100000000000
```

`--payout ASSET=maxPerTransfer/maxPerWindow[/windowSeconds]`, in the smallest unit (here 1,000
and 10,000 USDC per 24 hours). Repeat it per asset. A guardian is a funded account of somebody on
call who can freeze the account and do nothing else; name several. `DEPLOYER_SECRET_KEY` is any funded
account; it pays, and has no key to anything afterwards. Running the command again is safe, and fails
if what is there is not what you asked for.

**Read the result back from the chain, on another machine,** and compare it with what you meant. The
machine that deployed chose the code:

```sh
muxledger account show CACCOUNT...
```

Every line under `contracts` must say `of this build`. Anything else means that somebody else's code
decides who can move the money.

On Testnet contracts are archived after about a week, unless somebody asks for more:
`muxledger account extend CACCOUNT...`.

### Create the tenant

```sh
muxledger tenant create --name "Acme" --account CACCOUNT... --operator-key vault:transit/muxledger-operator
muxledger asset add Acme USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN
muxledger key create Acme --name backend --scopes read,write,withdraw
muxledger webhook set Acme --url https://acme.example/hooks/muxledger
muxledger doctor
```

The API key and the webhook secret are shown once. Keep the ID and the nonce key that `tenant create` prints at
least until there is a backup with this business in it: a database that has lost the business recognises its payouts
by the nonce key, and names what it reports by the ID. If the account already holds some of an asset when it is
added, that amount is booked to suspense as an opening balance; attribute it with `muxledger adjust`.

**Who submits**

| `SUBMITTER` |                                                                                                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `direct`    | Fee accounts from `SUBMITTER_SECRET_KEYS`. One payout at a time per account, so add accounts for throughput.                                                                                   |
| `relayer`   | OpenZeppelin Relayer 1.10+ with Channels 0.21+. `RELAYER_URL`, `RELAYER_API_KEY`, and `RELAYER_PLUGIN_ID` if you run it yourself. Set `RELAYER_CONCURRENCY` to the number of channel accounts. |
| `none`      | No payouts                                                                                                                                                                                     |

After changing `deploy/.env`, apply it with `docker compose -f deploy/docker-compose.yml up -d`.

## Without Docker

```sh
pnpm install --frozen-lockfile
pnpm build:ts
node apps/muxledger/dist/main.js serve
```

Node 22.12 or later, Postgres 15 or later. Run `migrate` as whoever owns the database, and services as
`muxledger_api`, `muxledger_ingestor`, `muxledger_withdrawals`, `muxledger_reconciler` and
`muxledger_webhooks`, or everything in one process as `muxledger_app`. Developers who sign in with a wallet
are served by `muxledger_onboarding`, in a process of its own ([onboarding.md](onboarding.md)). Create the roles
(`CREATE ROLE muxledger_app LOGIN PASSWORD ...`), and `migrate` grants them what they need, every time it
runs, and takes back what they are set to when they connect (`ALTER ROLE ... SET`): every role can do that to
itself. Services have to connect _as_ these roles: what each may say is decided by who has connected, so a role
that was made a member of `muxledger_ingestor` can do more than `muxledger_ingestor` itself.

## Upgrading

Back up, pull, `docker compose up -d --build`. Migrations run first. Services tolerate being replaced
one at a time: until it is its turn, an old one may refuse something that the new database does not
allow, but it cannot do it.

A deployment from before there were database roles has to create them once. Put the `..._DB_PASSWORD`
of `deploy/.env.example` into `deploy/.env`, then:

```sh
docker compose -f deploy/docker-compose.yml up -d postgres
docker compose -f deploy/docker-compose.yml exec postgres sh /docker-entrypoint-initdb.d/10-roles.sh
docker compose -f deploy/docker-compose.yml up -d --build
```

Contracts are not upgraded by this. `admin build upgrade` is an m-of-n operation and deserves its
own review.

## Configuration

| Variable                                                       | Default           |                                                                                                                  |
| -------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                 | required          | Postgres 15+, directly                                                                                           |
| `DATABASE_POOL_SIZE`                                           | 20                | Per process                                                                                                      |
| `STELLAR_RPC_URL`                                              | required          |                                                                                                                  |
| `STELLAR_RPC_HEADERS`                                          |                   | JSON object, sent to that URL only                                                                               |
| `BACKFILL_RPC_URL`, `BACKFILL_RPC_HEADERS`                     |                   | RPC with full history, for outages longer than the event window                                                  |
| `RECONCILE_RPC_URL`, `RECONCILE_RPC_HEADERS`                   | `STELLAR_RPC_URL` | Where balances, events and transactions are read a second time, and whether a payout happened. Another provider. |
| `RECONCILE_BACKFILL_RPC_URL`, `RECONCILE_BACKFILL_RPC_HEADERS` |                   | The same for what `RECONCILE_RPC_URL` has no more. Another provider than `BACKFILL_RPC_URL`.                     |
| `STELLAR_NETWORK_PASSPHRASE`                                   | required          |                                                                                                                  |
| `MUXLEDGER_ENCRYPTION_KEY`                                     | required          | 32 bytes, hex or base64; `webhooks` and the CLI only. Several, separated by commas, while rotating               |
| `SUBMITTER`                                                    | `none`            | `direct`, `relayer`, `none`                                                                                      |
| `SUBMITTER_SECRET_KEYS`                                        |                   | Comma separated                                                                                                  |
| `SUBMITTER_INCLUSION_FEE`                                      | 10000             | Stroops                                                                                                          |
| `RELAYER_URL`, `RELAYER_API_KEY`, `RELAYER_PLUGIN_ID`          |                   |                                                                                                                  |
| `RELAYER_CONCURRENCY`                                          | 8                 |                                                                                                                  |
| `WITHDRAWAL_AUTH_TTL_LEDGERS`                                  | 60                | How long a signature is valid, and so how long a lost payout takes to resolve                                    |
| `WITHDRAWAL_MAX_ATTEMPTS`                                      | 3                 | Signatures before giving up                                                                                      |
| `VAULT_ADDR`, `VAULT_TOKEN`, `VAULT_NAMESPACE`                 |                   |                                                                                                                  |
| `INGEST_POLL_MS`                                               | 1000              | More than 5000 is 5000                                                                                           |
| `WATCH_UNLISTED_TOKENS`                                        | true              | Record payments in tokens that are not listed                                                                    |
| `RECONCILE_INTERVAL_SECONDS`                                   | 300               | Payouts are checked when they are requested. This is how long a wrong balance can stand until it is noticed.     |
| `WEBHOOK_ALLOW_HTTP`                                           | false             | For receivers on a private network                                                                               |
| `WEBHOOK_ALLOW_PRIVATE_NETWORKS`                               | true              | Webhooks may go to this machine and private networks. `false` where people who only signed in set webhooks       |
| `PUBLIC_PAY`                                                   | false             | Serve the hosted pay page's data                                                                                 |
| `RATE_LIMIT_PER_MINUTE`                                        | 600               | Per API key, or per address without one                                                                          |
| `TRUST_PROXY`                                                  | false             | How many proxies are in front, or their addresses                                                                |
| `HOST`, `PORT`                                                 | 0.0.0.0, 8080     | API                                                                                                              |
| `METRICS_PORT`                                                 |                   | Prometheus metrics at `/metrics`                                                                                 |
| `LOG_LEVEL`                                                    | info              | JSON logs                                                                                                        |
| `DEPLOYER_SECRET_KEY`                                          |                   | CLI only: `account deploy`, `admin submit`                                                                       |
| `MUXLEDGER_OPERATOR`                                           | `USER`            | CLI only: who it was, for the audit log                                                                          |
| `MIGRATIONS_DIR`, `CONTRACT_ARTIFACTS`                         | set in the image  | Where migrations and contract code are                                                                           |
| `ALLOW_LOCAL_OPERATOR_KEY`                                     | false             | Accept a `local:` operator key on Mainnet. Do not.                                                               |

Dashboard: `MUXLEDGER_API_URL`, `DASHBOARD_SECRET` (32 characters or more), `DASHBOARD_INSECURE_COOKIE`,
`DASHBOARD_PAGES` (`admin`, `pay`, or `all`), and for the pay page `STELLAR_RPC_URL`,
`STELLAR_RPC_HEADERS`.
