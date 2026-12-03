# Acme Pay

An example of a business that uses MuxLedger, whose users hold their own money. They sign up, make an account of their
own on Stellar on MuxLedger's signing page (with a passkey, or their Stellar wallet), receive, and send: Acme asks
for each payment, and they approve it there. Next to the app, a panel shows every call between Acme's server and
MuxLedger while it happens, and what Acme sends on the network itself.

**For Testnet.** Acme is not a real company. Users are kept in a file, because this is an example; their money is not
kept anywhere by Acme: it is in their own accounts, and MuxLedger is asked what is in them.

## What to look at

| What                                                                                 | Where                                                          |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Signing up asks for an account, once, whatever happens; the user makes it themselves | `#account` in [`src/acme.ts`](src/acme.ts)                     |
| A new link to make it, before the first one expires                                  | `#setUpLink`                                                   |
| What they hold, what arrived, and their payments                                     | `overview`                                                     |
| Sending: Acme asks, once per click, and sends the user to approve it                 | `send`                                                         |
| Their address to be paid at: `W...`, their account with their number at Acme         | `depositAddress`, and `deposit_address` in the API             |
| Test money: sent on Testnet from Acme's own account, and reported like any deposit   | [`src/gift.ts`](src/gift.ts), `gift`                           |
| Hearing of accounts, deposits and payments: verified, and handled once               | `webhook`                                                      |
| What users are told when something is refused                                        | `WORDS`                                                        |
| The client, and writing down what it says without the key                            | [`src/muxledger.ts`](src/muxledger.ts)                         |
| Sessions, limits, and taking nothing from other sites                                | [`src/auth.ts`](src/auth.ts), [`src/server.ts`](src/server.ts) |

The browser talks to Acme's server, and to MuxLedger's signing page, where it is sent to make the account and to
approve payments. The API key and the webhook secret never leave Acme's server. Acme cannot move its users' money:
its key asks; they approve.

## Running it

Next to a MuxLedger with a signing page ([Accounts customers hold](../../docs/self-custody.md#run-it)), with the key of
a business without a pooled account (`read,write`):

```sh
MUXLEDGER_URL=https://... MUXLEDGER_API_KEY=mxl_... \
ACME_SECRET=$(openssl rand -hex 32) ACME_INSECURE_COOKIE=true \
  pnpm --filter @muxledger/acme dev
```

On a server, with [`docker-compose.acme.yml`](../../deploy/docker-compose.acme.yml), and a site of its own in
`deploy/sites` ([On one server](../../docs/vps.md)) that leads to `acme:4000`.

| Variable                                                |                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `MUXLEDGER_URL`, `MUXLEDGER_API_KEY`                    | The API, and the key of the business                                                                  |
| `MUXLEDGER_WEBHOOK_SECRET`                              | `whsec_...`. Without it, what happens shows up within 20 seconds instead of at once                   |
| `ACME_SECRET`                                           | 32 characters or more. Signs sessions                                                                 |
| `ACME_URL`                                              | Where browsers reach Acme: the signing page sends users back here. `http://localhost:4000` by default |
| `ACME_FILE`                                             | Where users are kept                                                                                  |
| `ACME_INVITE`                                           | A code that one has to know to sign up. Without it, everybody can                                     |
| `ACME_GIFT`, `ACME_GIFT_SECRET`                         | Test XLM that a user may take once (`5`), and the Testnet key (`S...`) of the account it comes from   |
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE`         | Where test money is sent; Testnet by default                                                          |
| `ACME_EXPLORER_URL`                                     | Where transactions can be looked up                                                                   |
| `PORT`, `HOST`, `TRUST_PROXY=1`, `ACME_INSECURE_COOKIE` | 4000, 0.0.0.0; behind one proxy; only without TLS, on one's own machine                               |

## What a real app would do differently

A database instead of a file. E-mail or phone, a second factor, and what the law asks for. Telling users, before they
approve, what a payment is for. A list of addresses that the user has paid before. Somebody who is told about
`fees.low`: here, it is in the log.
