# Developers who sign in with a wallet

On a server that you run for others, developers can sign in to the dashboard with a Stellar wallet and make
businesses of their own, without asking you for anything. Each business gets a pooled account that their wallet
owns, its API keys and its webhook. For now this runs on Testnet only, and only for whoever has an invitation code.

## Who holds which key

| Key                             | Where it is                                              | What it can do                                                                                                    |
| ------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| The developer's wallet key      | In their wallet. It is never sent anywhere.              | Signs them in. Is the admin and the guardian of their pooled account: decides who may move money, and can stop it |
| The payout key of each business | On your server, sealed with `OPERATOR_SEAL_KEY`          | Signs payouts within the limits that the account itself enforces (100 a payout and 1,000 a day, by default)       |
| API keys                        | Shown to the developer once. Your server keeps a hash    | What the developer's backend calls the API with                                                                   |
| The webhook secret              | Shown to the developer once. Your server keeps it sealed | Signs the webhooks of that business                                                                               |
| The deployer key                | On your server                                           | Pays for the contracts of new accounts. It has no rights over them                                                |

Every business has a payout key of its own: one that leaks moves nothing of another business, and nothing beyond
its limits. Whoever owns the account can take it out at any time, without you, with their wallet's key and the
command line (`muxledger admin build remove-rule`, `admin sign`, `admin submit`, as in
[operations.md](operations.md)), or stop everything at once as its guardian (`muxledger account freeze`).

## What onboarding may do

It runs as a database role of its own, `muxledger_onboarding`. The database lets that role:

- make a business, with its pooled account, payout key and assets, in one transaction;
- make and revoke API keys, and set the webhook, of businesses that it made;
- sign developers in, and use up invitations.

It cannot move money or say that money moved, read a webhook secret, an API key or a payout key, un-revoke a key,
or touch a business that was made at the command line. That is enforced by the database itself, not by the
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

   | Variable                         | Default              | Meaning                                                                                        |
   | -------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------- |
   | `ONBOARDING_TOKEN`               |                      | At least 32 random characters. The dashboard has the same; nothing else talks to onboarding    |
   | `ONBOARDING_SESSION_SECRET`      |                      | At least 32 random characters. Signs the sessions of developers; a new one signs everybody out |
   | `OPERATOR_SEAL_KEY`              |                      | 32 bytes, hex or base64. Seals payout keys. The withdrawals service needs it too. Back it up   |
   | `DEPLOYER_SECRET_KEY`            |                      | An `S...` key of a funded account. Pays for new accounts                                       |
   | `MUXLEDGER_ENCRYPTION_KEY`       |                      | The webhooks service's: onboarding seals webhook secrets with it                               |
   | `WEBHOOK_ALLOW_PRIVATE_NETWORKS` | true                 | Must be `false`                                                                                |
   | `ONBOARDING_ASSETS`              | XLM and Testnet USDC | `ASSET=maxPerPayout/maxPerWindow[/seconds]`, separated by commas, in the smallest unit         |
   | `ONBOARDING_MAX_BUSINESSES`      | 3                    | Per developer                                                                                  |
   | `ONBOARDING_ADMINS`              |                      | Wallets (`G...`) that read and decide requests for a code, separated by commas                 |
   | `DASHBOARD_KEY_SIGN_IN`          | on                   | `localhost`: API keys sign in only through an SSH tunnel; everybody else uses a wallet         |
   | `ONBOARDING_PORT`                | 8090                 | Keep it off the internet                                                                       |

   Without `OPERATOR_SEAL_KEY`, payouts of these businesses stop: keep it where you keep your backups, and
   apart from them.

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
restores it. A new one lives about a week. Onboarding extends each account that it made, and the contracts that the
account relies on, right after making it, and checks every six hours: whatever has less than a month left is
extended to four months. The deployer key pays for it, so keep that account funded. `muxledger doctor` says how
long each account has, and `muxledger account extend` does the same by hand.

## What stops abuse

A developer needs an invitation the first time. Challenges expire after five minutes and are used once. Each
address of whoever uses the dashboard gets ten challenges a minute, and three new businesses an hour; a developer
runs up to `ONBOARDING_MAX_BUSINESSES`, and each business up to 20 API keys. New accounts are deployed one at
a time.

## Not yet

- Mainnet. Onboarding refuses to start on it, and `sealed:` payout keys are refused there unless
  `ALLOW_SEALED_OPERATOR_KEY=true`. Mainnet wants payout keys in a KMS, and an audit.
- Changing limits or taking out the payout key from the dashboard. Browser wallets cannot sign those
  operations yet; the command line can, with the wallet's key.
