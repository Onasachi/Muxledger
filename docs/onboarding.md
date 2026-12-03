# Developers who sign in with a wallet

On a server that you run for others, developers can sign in to the dashboard with a Stellar wallet and make
businesses of their own, without asking you for anything. Each business gets its API keys, its webhook and, from the
signing service, a fee account; its customers hold accounts of their own ([Accounts customers hold](self-custody.md)).
For now this runs on Testnet only, and only for whoever has an invitation code.

Until December 2026, each business made here got a pooled account that the developer's wallet owned, and a payout
key that the server sealed for it. Those businesses keep both ([Pooled accounts](pooled.md)); onboarding makes no
more of either.

## Who holds which key

| Key                                      | Where it is                                              | What it can do                                                                                          |
| ---------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| The developer's wallet key               | In their wallet. It is never sent anywhere.              | Signs them in. For a business made before: admin and guardian of its pooled account                     |
| API keys                                 | Shown to the developer once. Your server keeps a hash    | What the developer's backend calls the API with                                                         |
| The webhook secret                       | Shown to the developer once. Your server keeps it sealed | Signs the webhooks of that business                                                                     |
| The deployer key                         | On your server                                           | Pays for keeping the pooled accounts of businesses made before from being archived. No rights over them |
| The payout key of a business made before | On your server, sealed with `OPERATOR_SEAL_KEY`          | Signs its payouts, within the limits that its pooled account enforces                                   |

What customers sign with, and the fee accounts, are the signing service's: [Accounts customers hold](self-custody.md).

A business made before keeps a payout key of its own: one that leaks moves nothing of another business, and nothing
beyond its limits. Whoever owns its pooled account can take the key out at any time, without you, with their
wallet's key and the command line (`muxledger admin build remove-rule`, `admin sign`, `admin submit`, as in
[operations.md](operations.md)), or stop everything at once as its guardian (`muxledger account freeze`).

## What onboarding may do

It runs as a database role of its own, `muxledger_onboarding`. The database lets that role:

- make a business and list its assets, in one transaction: without a pooled account or a payout key, which it
  may not write;
- make and revoke API keys, and set the webhook, of businesses that it made;
- sign developers in, and use up invitations.

It cannot move money or say that money moved, read a webhook secret, an API key or a payout key, un-revoke a key,
give a key the `withdraw` scope of a business without a pooled account, or touch a business that was made at the
command line. That is enforced by the database itself, not by the
service, and tested (`test/db/onboarding.test.ts`). The service refuses to start as any other role.

Webhooks of these businesses go over https to addresses that the whole internet can reach, and never to your
server or its network: onboarding refuses to start unless `WEBHOOK_ALLOW_PRIVATE_NETWORKS=false`, which then
holds for every webhook of the deployment.

## Run it

1. The role. Set `ONBOARDING_DB_PASSWORD` before Postgres starts for the first time. On a database from before,
   set it and run the role script once, then migrate:

   ```sh
   docker compose -f deploy/docker-compose.yml exec postgres sh /docker-entrypoint-initdb.d/10-roles.sh
   docker compose -f deploy/docker-compose.yml run --rm migrate
   ```

2. The settings:

   | Variable                         | Default              | Meaning                                                                                         |
   | -------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
   | `ONBOARDING_TOKEN`               |                      | At least 32 random characters. The dashboard has the same; nothing else talks to onboarding     |
   | `ONBOARDING_SESSION_SECRET`      |                      | At least 32 random characters. Signs the sessions of developers; a new one signs everybody out  |
   | `DEPLOYER_SECRET_KEY`            |                      | An `S...` key of a funded account. Keeps the pooled accounts of businesses made before alive    |
   | `MUXLEDGER_ENCRYPTION_KEY`       |                      | The webhooks service's: onboarding seals webhook secrets with it                                |
   | `WEBHOOK_ALLOW_PRIVATE_NETWORKS` | true                 | Must be `false`                                                                                 |
   | `ONBOARDING_ASSETS`              | XLM and Testnet USDC | `ASSET=maxPerPayout/maxPerWindow[/seconds]`, separated by commas. The limits are no longer used |
   | `ONBOARDING_MAX_BUSINESSES`      | 3                    | Per developer                                                                                   |
   | `ONBOARDING_ADMINS`              |                      | Wallets (`G...`) that read and decide requests for a code, separated by commas                  |
   | `DASHBOARD_KEY_SIGN_IN`          | on                   | `localhost`: API keys sign in only through an SSH tunnel; everybody else uses a wallet          |
   | `ONBOARDING_PORT`                | 8090                 | Keep it off the internet                                                                        |

   Onboarding no longer needs `OPERATOR_SEAL_KEY`. The withdrawals service does, for the payout keys of businesses
   made before: without it, their payouts stop. Keep it where you keep your backups, and apart from them.

3. The service, as `muxledger_onboarding`, alone in its process. With Docker, set the variables above in
   `deploy/.env` (with `ONBOARDING_URL=http://onboarding:8090` for the dashboard) and:

   ```sh
   docker compose -f deploy/docker-compose.yml --profile onboarding up -d
   ```

   Without it: `muxledger serve --only onboarding`. The dashboard reaches it with `ONBOARDING_URL` and
   `ONBOARDING_TOKEN`, and then offers sign-in with a wallet. Developers have to reach the dashboard itself: if it is
   behind a password of your proxy, they cannot sign in.

4. Invitations. A code is shown once; only its hash is kept:

   ```sh
   muxledger invite create --uses 20 --days 14 --note "first developers"
   muxledger invite list
   ```

## Requests for a code

The sign-in page links to a form where developers ask for a code: their name, email address, what they build, and
the wallet they mean to use, if they like. Nobody is told whether somebody asked before, and each email address has
one request waiting at most. Each address on the internet can send five an hour.

Whoever's wallet is in `ONBOARDING_ADMINS` sees **Requests for a code** in the dashboard. **Approve** makes a code
for that one developer, for two weeks, and offers an email with it, ready to send from your own mail program.
**Decline** says nothing to anybody. At the command line, the same:

```sh
muxledger invite requests                       # who waits
muxledger invite approve <request> --days 14    # the code, shown once, and where to send it
muxledger invite decline <request>
muxledger invite forget <request>               # for whoever wants their request deleted
```

Invitations that onboarding makes are for one developer and a month at most: the database refuses any other.

## Keeping accounts from being archived

Stellar archives a contract that nobody extends, and an archived pooled account pays nothing out until somebody
restores it. Every six hours, onboarding checks the pooled accounts of the businesses that it made before, and the
contracts that they rely on: whatever has less than a month left is extended to four months. The deployer key pays
for it, so keep that account funded. `muxledger doctor` says how long each account has, and
`muxledger account extend` does the same by hand. The accounts that customers hold, the signing service keeps.

## What stops abuse

A developer needs an invitation the first time. Challenges expire after five minutes and are used once. Each
address of whoever uses the dashboard gets ten challenges a minute, and three new businesses an hour; a developer
runs up to `ONBOARDING_MAX_BUSINESSES`, and each business up to 20 API keys.

## Not yet

- Mainnet. Onboarding refuses to start on it, and `sealed:` payout keys are refused there unless
  `ALLOW_SEALED_OPERATOR_KEY=true`. Mainnet wants an audit.
- For a business made before: changing limits or taking out the payout key from the dashboard. Browser wallets
  cannot sign those operations yet; the command line can, with the wallet's key.
