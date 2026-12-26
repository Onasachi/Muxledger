# MuxLedger

![MuxLedger](brand/logo/lockup-horizontal-small.png)

**One account. Every customer accounted for.**

**Let the customers of an app hold their money themselves, on Stellar, and still build payments into the app.** Each
customer makes an account of their own, with a passkey or their own Stellar wallet, and only they can move what is in
it: not the business, and not MuxLedger. The business's server asks for payments; the customer approves each one.
MuxLedger runs the page where they do that, tells the business what arrives and what each customer holds, and pays
the network fees, if the business wants it to.

> **Not audited, and not run on Mainnet yet.** It runs on Testnet. See [what was tested](docs/testing.md) and
> [what is left before Mainnet](docs/security.md#before-mainnet).

## Built during Stellar Hacks: Full Orbit

MuxLedger is entered in **Stellar Hacks: Full Orbit** (14 to 29 December 2026). Most of it existed before: the
accounts customers hold, the signing page, the API, the SDK, the dashboard and the hosted Testnet service. The tag
`hackathon-start` marks the last commit before the hackathon, so `git diff hackathon-start..main` shows exactly what
was built during it:

1. **Allowances.** A customer lets a business take up to an amount in each period, paid only to one address, until
   they end it. It is a rule on the customer's own smart account, which Stellar enforces at every payment: more,
   sooner, to anybody else, or after it ended is refused. The business's key can do nothing else, and MuxLedger never
   holds it. See [Allowances](docs/self-custody.md#allowances), the [API](docs/api.md) and the [SDK](docs/sdk.md).
2. **[Checkout](apps/checkout/README.md)**, the first app built on MuxLedger: pay links and subscriptions. A shop
   makes a link for an amount; whoever opens it pays in a minute, without a wallet if they have none; the money lands
   straight in the shop's own account, at an address of the link's own (`W...`, new in Protocol 30). Subscriptions are
   paid each period within the allowance the subscriber approved once.

**Watch it:** https://youtu.be/YGD3N0jDXAE, a demo of 2 minutes 41 seconds, recorded on the live site.

**Try it:** https://checkout.5-222-2-40.sslip.io, on Testnet, next to the hosted MuxLedger. How to, in four steps:
[Checkout's README](apps/checkout/README.md#try-it).

**On Stellar Testnet**, on the live site, by hand on a phone with real passkeys (26 December 2026):

| What                                                                          | Transaction                                                                                                                |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A customer with no wallet pays a 5 XLM link with a passkey                    | [`9519063c…`](https://stellar.expert/explorer/testnet/tx/9519063cc7fba4a89c7dbb4750219b37cef9dd1bc8cdd4a3e366978c19b5094f) |
| They allow a 2 XLM hourly subscription: a rule added to their own account     | [`c38700ac…`](https://stellar.expert/explorer/testnet/tx/c38700acb725a2bb4cac37c18b82582dd5c80d0f7001f1f1522afe3c8d9acbc4) |
| Its first payment, taken by Checkout's key within that rule, one second later | [`ab30254d…`](https://stellar.expert/explorer/testnet/tx/ab30254d94e43014a32ee233d14752232ed81a53b3811fc4d280725e2d1a585f) |
| Its second payment, taken by itself an hour later                             | [`b38f450b…`](https://stellar.expert/explorer/testnet/tx/b38f450bb549e6a0806cf57797cd493e19a2e99efb88ef391445710e77287d61) |
| A subscriber ends theirs: the rule is taken off their account (24 December)   | [`75541929…`](https://stellar.expert/explorer/testnet/tx/755419299bd3e3e921de20ad822cc305b9e11e017fdd8e6c6f05b294a5beb435) |

More, and what is not done: [Checkout's README](apps/checkout/README.md#on-testnet).

## Contents

1. [In two minutes](#in-two-minutes)
2. [Who is who](#who-is-who)
3. [Words](#words)
4. [How it goes](#how-it-goes)
5. [Who pays what](#who-pays-what)
6. [Who has to trust whom](#who-has-to-trust-whom)
7. [Pooled accounts (retired)](#pooled-accounts-retired)
8. [Reference: API and webhooks](#reference)
9. [Try it on your machine](#try-it-on-your-machine)
10. [More documentation](#more-documentation)

## In two minutes

A business wants its customers to hold money in its app: a wallet, a shop, a game, a payroll or remittance service.
If the business holds that money, it carries the risk and the duty of a custodian, and its customers have to trust it.
MuxLedger lets the customers hold it instead:

- Each customer makes **an account of their own** on Stellar, on MuxLedger's signing page: with a **passkey** (their
  face, fingerprint or PIN, on their phone or laptop), or by connecting **their own Stellar wallet**.
- **Only they can move what is in it.** The account is a smart account whose only signers are their passkeys, or
  their wallet's own account. No key of the business or of MuxLedger can sign for it.
- Anybody can **pay into** it: it is an ordinary Stellar address. MuxLedger tells the business what arrived, and reads
  what each customer holds from the network itself.
- When money is to leave, the business **asks**: its server asks for a payment, and the customer sees exactly that
  on the signing page, and approves it or declines it.
- A customer with a passkey adds a **backup device**, so that losing a phone does not lose their money.
- Every transaction on Stellar pays a small **network fee**, in XLM. The business's fee account pays it, or the
  customers pay their own: the business chooses.

## Who is who

|              | Who                                                               | Has                                                                | Does                                                                       |
| ------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| **Customer** | Someone who uses the app                                          | An account on Stellar, and the passkey or wallet that signs for it | Makes the account, approves or declines payments, adds a backup device     |
| **Business** | The company whose app it is                                       | An API key and a webhook secret, on its own server; a fee account  | Asks customers for accounts and payments, shows what they hold             |
| **Operator** | Whoever runs the MuxLedger server: the business itself, or a host | The server, the signing page, the sealed keys of fee accounts      | Keeps it running. Pays fees and keeps accounts alive. Moves nobody's money |

## Words

| Word                | Meaning                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| **Passkey account** | A smart account (`C...`) that only the customer's passkeys sign for                                |
| **Wallet account**  | The customer's own Stellar account (`G...`), connected from their wallet                           |
| **Signing page**    | MuxLedger's page where customers make their account, approve payments and add backup devices       |
| **Link**            | A one-time link to the signing page, for one customer and one thing. The business sends it to them |
| **Payment**         | What the business asks a customer to pay out of their account. Nothing moves until they approve it |
| **Fee account**     | The business's own XLM account that pays network fees. It has no say over any customer's account   |
| **Smallest unit**   | Amounts are whole numbers. Stellar assets have 7 decimals: `"250000000"` is 25 USDC                |

## How it goes

```
 Customer                  Business server             MuxLedger                    Stellar
    |  signs up in the app       |                          |                           |
    |--------------------------->|  POST /v1/accounts       |                           |
    |                            |------------------------->|                           |
    |       link                 |<-------------------------|                           |
    |<---------------------------|                          |                           |
    |  passkey or wallet, on the signing page               |  deploys the account      |
    |------------------------------------------------------>|-------------------------->|
    |                            |  account.ready           |                           |
    |                            |<-------------------------|                           |
    |                     anybody pays into the account (C... or G...)                  |
    |                            |  deposit.received        |  watches the network      |
    |                            |<-------------------------|<--------------------------|
    |                            |  POST .../payments       |                           |
    |       link: approve?       |------------------------->|                           |
    |<---------------------------|<-------------------------|                           |
    |  approves, with the passkey or the wallet             |  sends what they signed   |
    |------------------------------------------------------>|-------------------------->|
    |                            |  payment.confirmed       |                           |
    |                            |<-------------------------|                           |
```

1. **A developer makes a business**: in the dashboard of a MuxLedger server, signed in with a Stellar wallet, or at
   the command line of their own server. It gets a fee account; on Testnet, with XLM in it.
2. **Their server gets an API key**, and an address for webhooks.
3. **A customer signs up in the app.** The server asks for an account (`POST /v1/accounts`) and sends the customer
   the link. On the signing page they choose a passkey, or connect their wallet. The server hears `account.ready`.
4. **Money arrives** in the account from anywhere. The server hears `deposit.received`, and
   `GET /v1/accounts/:id/balances` says what the account holds.
5. **The customer wants to pay**, or the app wants them to: the server asks for a payment
   (`POST /v1/accounts/:id/payments`) and sends the link. The customer approves it on the signing page, with the
   passkey or the wallet. The server hears `payment.confirmed`, or `payment.declined`, or `payment.failed`.
6. **A backup device**: right after a passkey account is made, the signing page offers one; the server can send a
   link for one at any time.

Every call, field and webhook: [Accounts customers hold](docs/self-custody.md).

## Who pays what

| What                            | Who pays                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Making an account               | The business's fee account: about 1 XLM for a passkey account, most of it rent for its storage on Stellar |
| Adding a backup device          | The business's fee account                                                                                |
| A payment out of an account     | The business's fee account, or the customer: the business chooses (`PATCH /v1/fee-account`)               |
| Keeping accounts from archiving | The operator, every six hours, for the passkey accounts made on its server                                |
| What a customer holds           | Nobody but the customer can spend it. Nothing is taken from it but what they approve                      |

A payment costs a fraction of an XLM in fees: about 0.03 XLM on Testnet.

## Who has to trust whom

- **Customers trust nobody with their money.** Their account accepts no signature but theirs. The business can ask;
  it cannot take. Neither can MuxLedger, nor whoever pays the fees.
- **Customers trust the signing page to show what they sign.** It is served by whoever runs MuxLedger. It checks
  what the signing service prepared against what it shows before any passkey signs, and every new account on the
  network. It holds no key, and sees only signatures; a passkey signs only on the page's own domain, so no other
  website can have a customer sign for their account. A wallet shows what it signs as well.
- **The business trusts MuxLedger to tell it what arrived**, and can check it on the network: every account is public.
- **Whoever runs MuxLedger holds the key of each fee account.** Keep on it what fees need, and no more.
- **The contracts decide.** A passkey account is the smart account in [`contracts/`](contracts/README.md), with a
  WebAuthn verifier that binds passkeys to the signing page's domain. They have not been audited.

## Pooled accounts (retired)

Until December 2026, the customers of a business on MuxLedger had `W...` deposit addresses into one smart account of
the business, the _pooled account_, and MuxLedger kept the books of whose money was whose. Businesses made now have
none. A business that has one keeps it, and it works as it did: deposits, transfers between customers, payouts within
on-chain limits, and the books compared with the chain all the time. All of that is in
[Pooled accounts (retired)](docs/pooled.md).

## Reference

**Scopes of an API key:** `read` (look at everything of the business) and `write` (ask customers for accounts,
payments and backup devices, and choose who pays the fees). A business with a pooled account has `withdraw` as well,
for payouts.

| What for | Calls                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------- |
| Accounts | `POST/GET /v1/accounts`, `GET /v1/accounts/:id`, `GET .../balances`, `GET .../deposits`         |
| Links    | `POST /v1/accounts/:id/set-up-links`, `POST /v1/accounts/:id/device-links`                      |
| Payments | `POST /v1/accounts/:id/payments`, `GET /v1/payments`, `GET /v1/payments/:id`, `POST .../cancel` |
| Fees     | `GET /v1/fee-account`, `PATCH /v1/fee-account`                                                  |
| Checks   | `GET /v1/status`, `GET /v1/assets`                                                              |
| Webhooks | `GET /v1/webhooks/deliveries`, `POST .../:id/redeliver`                                         |

| Webhook                                                   | When                                            |
| --------------------------------------------------------- | ----------------------------------------------- |
| `account.ready`                                           | A customer made their account                   |
| `deposit.received`                                        | Money arrived in a customer's account           |
| `payment.confirmed`, `payment.declined`, `payment.failed` | How a payment that you asked for ended          |
| `device.added`                                            | A backup device signs for a passkey account now |
| `fees.low`                                                | The fee account is running out of XLM           |

Errors, limits and every field: [API](docs/api.md). The calls of pooled accounts: [Pooled accounts](docs/pooled.md).
All commands: `muxledger --help`.

## Try it on your machine

Docker, Node 24 (22.12 or later works) and pnpm. Nothing leaves your machine.

```sh
pnpm install
pnpm build:ts
pnpm dev:up      # Postgres, Vault, and a Stellar network of your own on Protocol 30
pnpm demo        # a business with a pooled account: customers, deposits, payouts; an API key
```

Then, for the dashboard, with the API key from the demo to sign in:

```sh
MUXLEDGER_API_URL=http://127.0.0.1:8090 STELLAR_RPC_URL=http://localhost:8000/rpc \
DASHBOARD_SECRET=$(openssl rand -hex 32) DASHBOARD_INSECURE_COOKIE=true \
  pnpm --filter @muxledger/dashboard dev
```

`pnpm demo` is of the pooled model, retired since. For accounts that customers hold, run the signing page and its
service as [Accounts customers hold](docs/self-custody.md#run-it) says. On Testnet, with real wallets:
[On one server](docs/vps.md).

**An example of a business** is in [`apps/acme`](apps/acme/README.md): its users make accounts of their own, receive
test money, and send it, approving each payment on the signing page; a panel shows what its server asks of MuxLedger.

## More documentation

The pages in [`docs/`](docs/README.md) are also a website, with a quickstart and guides for developers:
`pnpm --filter @muxledger/docs start`.

|                                                 |                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| [Accounts customers hold](docs/self-custody.md) | How customers make accounts and approve payments; the API and webhooks    |
| [Guides](docs/guides/README.md)                 | Webhooks, errors and retries, going live                                  |
| [Pooled accounts (retired)](docs/pooled.md)     | The model before December 2026, for businesses that still have one        |
| [Quickstart](docs/quickstart.md)                | A deposit, a transfer and a payout on Testnet, with a pooled account      |
| [Architecture](docs/architecture.md)            | How the pooled account works, and why payouts cannot happen twice         |
| [API](docs/api.md)                              | Endpoints, errors, webhooks                                               |
| [SDK](docs/sdk.md)                              | The TypeScript client: every method and type                              |
| [Agent skills](docs/agent-skills.md)            | The MuxLedger skill for Claude Code, Codex, Cursor and other agents       |
| [Self-hosting](docs/self-hosting.md)            | From nothing to a running business                                        |
| [Sign-in with a wallet](docs/onboarding.md)     | Developers make businesses of their own, on a server that you run         |
| [On one server](docs/vps.md)                    | The same on one virtual server, with HTTPS                                |
| [On Render](docs/render.md)                     | Testnet, without a server of one's own                                    |
| [On Vercel](docs/vercel.md)                     | The dashboard, if it is to be somewhere else                              |
| [Contributing](docs/contributing.md)            | Working on the SDK, the rest, and these docs                              |
| [Publishing](docs/publishing.md)                | The SDK, on npm                                                           |
| [Operations](docs/operations.md)                | Alerts and runbooks                                                       |
| [Security](docs/security.md)                    | Who can do what, limits, checklist for Mainnet                            |
| [Testing](docs/testing.md)                      | What is tested and how to run it                                          |
| [Wallets](docs/wallets.md)                      | Who can pay a `W...` address                                              |
| [Verified](docs/verified.md)                    | What was verified about Protocol 30 and its tools, and what it changed    |
| [Contracts](contracts/README.md)                | The smart account, its policies, the WebAuthn verifier, the fee forwarder |

```
contracts/            smart account, policies, WebAuthn verifier, fee forwarder (Rust, OpenZeppelin)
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
  dashboard/          console, signing page, and the pay page of pooled accounts
  acme/               an example of a business that uses all this
deploy/               Docker Compose, migrations
test/                 database, integration, chaos and soak tests
docs/
```

## Licence

[MIT](LICENSE), but for `packages/stellar` and `packages/ingestor`, which are Apache-2.0.
