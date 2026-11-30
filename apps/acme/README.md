# Acme Pay

An example of a business that uses MuxLedger: people sign up, get a deposit address, receive, send and withdraw. Next to
the app, a panel shows every call between Acme's server and MuxLedger while it happens, for developers and for those
who want to see what they would get.

**For Testnet.** Acme is not a real company. Users are kept in a file, because this is an example; balances are not
kept at all: MuxLedger is asked for them.

## What to look at

| What                                                                                         | Where                                                          |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Signing up makes a customer, once, whatever happens                                          | `#customer` in [`src/acme.ts`](src/acme.ts)                    |
| Balance and history                                                                          | `overview`                                                     |
| From user to user                                                                            | `send`                                                         |
| Withdrawing: the password again, a fee, and one key per click, so that nothing is paid twice | `withdraw`                                                     |
| Hearing of deposits and payouts: verified, and handled once                                  | `webhook`                                                      |
| What users are told when something is refused                                                | `WORDS`, `REASONS`                                             |
| The client, and writing down what it says without the key                                    | [`src/muxledger.ts`](src/muxledger.ts)                         |
| Sessions, limits, and taking nothing from other sites                                        | [`src/auth.ts`](src/auth.ts), [`src/server.ts`](src/server.ts) |

The browser talks to Acme's server only. The API key and the webhook secret never leave it.

## Running it

Next to `pnpm demo` (see the [README](../../README.md#try-it-on-your-machine)), with the API key that it prints:

```sh
MUXLEDGER_URL=http://127.0.0.1:8090 MUXLEDGER_API_KEY=mxl_... \
ACME_SECRET=$(openssl rand -hex 32) ACME_INSECURE_COOKIE=true ACME_GIFT=USDC=5 \
  pnpm --filter @muxledger/acme dev
```

On a server, with [`docker-compose.acme.yml`](../../deploy/docker-compose.acme.yml), and a site of its own in
`deploy/sites` ([On one server](../../docs/vps.md)) that leads to `acme:4000`:

```sh
muxledger key create Acme --name acme-pay --scopes read,write,withdraw      # ACME_API_KEY
muxledger webhook set Acme --url https://<its name>/hooks/muxledger         # ACME_WEBHOOK_SECRET
```

| Variable                                                |                                                                                                                                                |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `MUXLEDGER_URL`, `MUXLEDGER_API_KEY`                    | The API, and the key of the business                                                                                                           |
| `MUXLEDGER_WEBHOOK_SECRET`                              | `whsec_...`. Without it, deposits show up within 20 seconds instead of at once                                                                 |
| `ACME_SECRET`                                           | 32 characters or more. Signs sessions                                                                                                          |
| `ACME_FILE`                                             | Where users are kept                                                                                                                           |
| `ACME_INVITE`                                           | A code that one has to know to sign up. Without it, everybody can                                                                              |
| `ACME_FEE`                                              | What a payout costs a user, for instance `0.05`                                                                                                |
| `ACME_GIFT`                                             | What a user may take once, for instance `XLM=5,USDC=1`. It comes from Acme's own balance: the address to pay into is in the log when it starts |
| `ACME_PAY_URL`                                          | The hosted pay page, for wallets that do not know `W...`: `https://.../pay/`                                                                   |
| `ACME_EXPLORER_URL`                                     | Where transactions can be looked up                                                                                                            |
| `ACME_SAMPLE_DESTINATION`                               | An address for those who have none, to try a payout with                                                                                       |
| `PORT`, `HOST`, `TRUST_PROXY=1`, `ACME_INSECURE_COOKIE` | 4000, 0.0.0.0; behind one proxy; only without TLS, on one's own machine                                                                        |

## What a real app would do differently

A database instead of a file. E-mail or phone, a second factor, and what the law asks for before money moves. Limits per
user and day. A list of payout addresses that the user has confirmed before. Somebody who is told about
`reconciliation.mismatch`, `outflow.unexpected`, `deposit.suspense` and `event.voided`: here, they are in the log.
