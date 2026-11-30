# On Render

For Testnet. All of MuxLedger runs in one process there, with one role in the database, and the operator key is
an environment variable. For Mainnet, see [Self-hosting](self-hosting.md): services with roles of their own, and
keys in a KMS or Vault.

## What it makes

[`render.yaml`](../render.yaml) is a [Blueprint](https://render.com/docs/infrastructure-as-code). In November 2026:

| What                          |                                                         | US$ a month |
| ----------------------------- | ------------------------------------------------------- | ----------- |
| `muxledger-testnet`           | API, ingestor, payouts, reconciler, webhooks. Always on | 7           |
| `muxledger-testnet-db`        | Postgres 17, 1 GB of disk, not reachable from outside   | 6.30        |
| `muxledger-testnet-dashboard` | For who has an API key. Sleeps when nobody visits       | 0           |
| `muxledger-testnet-pay`       | The pay page, for strangers. Sleeps when nobody visits  | 0           |

Not on a free plan: that one [sleeps](https://render.com/docs/free) after 15 minutes without a visitor, and what
sleeps neither credits deposits nor makes payouts, until somebody wakes it. With a tenth of a processor that takes a
minute and a half. A free database is deleted after 30 days, and a grace period.

Whoever owns the database migrates it, at every start. What serves connects as `muxledger_app`, which can neither
change tables nor switch off triggers, and the owner's password is not in its environment.

## Making it

1. A Render account, with a way to pay. Connect Bitbucket (or wherever your copy of this repository is).
2. **New → Blueprint**, this repository, branch `main`, **Deploy Blueprint**. Render asks for nothing: what is
   secret here, it makes up itself.
3. Set the Blueprint's **Auto Sync** to off, if nobody who pushes should change what runs.

Then, in the **Shell** of `muxledger-testnet`: `muxledger doctor`, and the rest of [Self-hosting](self-hosting.md)
with `muxledger ...` instead of `docker compose ... cli ...`. The API is at `https://<name>.onrender.com/v1/...`.

Payouts are queued until these are in the **Environment** of `muxledger-testnet` (**Add from .env** takes all of them
at once):

| Variable                |                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `SUBMITTER`             | `direct`                                                                               |
| `SUBMITTER_SECRET_KEYS` | `S...` of a funded account that pays the fees                                          |
| `TESTNET_OPERATOR_SEED` | `S...` of the operator, for a tenant with `--operator-key local:TESTNET_OPERATOR_SEED` |

The callers' addresses, which rate limits without an API key go by: the request log says `remoteAddress`. If it is
not yours when you call, raise `TRUST_PROXY` to 2, or 3, until it is. Not further: whoever calls could say anything
then.

## Bringing a database along

Only one of them may make payouts. Once `muxledger-testnet` has been live (that makes its role), and the old one is
stopped:

1. Suspend `muxledger-testnet`.
2. Put your own address into the access list of `muxledger-testnet-db`, and nobody else's.
3. With its _external_ URL:

   ```sh
   pg_dump -U muxledger -d muxledger --no-owner --no-privileges --clean --if-exists > old.sql
   psql -X -q -v ON_ERROR_STOP=1 --single-transaction -f old.sql "<external URL>?sslmode=verify-full&sslrootcert=system"
   ```

4. Take your address out again, and resume `muxledger-testnet`. It gives the roles what they need when it starts.
5. `muxledger doctor`, and `muxledger verify`.

If a tenant has a webhook, `MUXLEDGER_ENCRYPTION_KEY` has to be the old one: put it into the Environment, and leave it
out of the Blueprint. MuxLedger notices that the database is another one, and for some minutes no payout fails that a
forgotten signature could still make.

## A new version

**Manual Deploy → Deploy latest commit**, of `muxledger-testnet` first. The old one runs until the new one is ready;
two at once do not get in each other's way.

## Backups

Render keeps what is needed to go back [three days](https://render.com/docs/postgresql-backups). Keep another
one somewhere else (as above, or **Export**), and `MUXLEDGER_ENCRYPTION_KEY` and the keys for payouts apart from it.
After going back, see [Operations](operations.md#the-database-was-restored).

## What was tried

The images as Render builds them, with 512 MB and half a processor, on a Postgres 17 with 256 MB and a tenth of one,
whose owner is not a superuser: all migrations, a database that was brought along (`verify` content, books that match
the chain), and two versions at once. The blueprint against Render's schema.
