# Introduction

MuxLedger lets the customers of an app hold their money themselves, on Stellar, while the app still builds payments
in. Each customer makes an account of their own, with a passkey or their own Stellar wallet, and only they can move
what is in it. The app's server asks for payments; the customer approves each one on MuxLedger's signing page.

> **Beta, on Testnet.** MuxLedger has not been audited and does not run on Mainnet yet. See
> [what is left before Mainnet](security.md#before-mainnet).

## Why it exists

An app that holds its customers' money is a custodian: it carries the risk of losing it, the duties that come with
it, and its customers have to trust it. On Stellar, a customer can hold an account themselves, but an app that wants
to take payments, pay fees for them and know what arrived has had to build all of that around them.

MuxLedger does that part. A passkey is enough to make an account, no seed phrase and no wallet to install; a customer
who has a wallet can use it instead. The app never touches a key.

## How it works, in short

- Each customer makes **an account of their own** on MuxLedger's signing page: a smart account (`C...`) that only
  their **passkeys** sign for, or their own **wallet** account (`G...`).
- **Only they can move what is in it.** No key of the app, of MuxLedger, or of whoever pays the fees can sign for it.
- Anybody can **pay into** it. MuxLedger tells the app what arrived, and reads what each customer holds from the
  network.
- When money is to leave, the app **asks**: the customer sees exactly what, how much and to whom on the signing page,
  and approves or declines.
- A customer with a passkey adds a **backup device**, so that losing a phone does not lose their money.
- The app's **fee account** pays the network fees, or its customers pay their own: the app chooses.

[Accounts customers hold](self-custody.md) has every call, link and webhook.

## Who does what

| Who          | Has                                                                     | Does                                                                    |
| ------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **Customer** | An account on Stellar, and the passkey or wallet that signs for it      | Makes the account, approves payments, adds a backup device              |
| **Business** | An API key and a webhook secret, on its own server; a fee account       | Asks customers for accounts and payments; shows what they hold          |
| **Operator** | The MuxLedger server, the signing page, the sealed keys of fee accounts | Keeps it running, pays fees, keeps accounts alive. Moves nobody's money |

You, as a developer, are usually building the business's side: a few calls from its server, and a webhook handler.

## Words

| Word                | Meaning                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| **Passkey account** | A smart account (`C...`) that only the customer's passkeys sign for                                |
| **Wallet account**  | The customer's own Stellar account (`G...`), connected from their wallet                           |
| **Signing page**    | Where customers make their account, approve payments and add backup devices                        |
| **Link**            | A one-time link to the signing page, for one customer and one thing                                |
| **Payment**         | What the business asks a customer to pay out of their account. Nothing moves until they approve it |
| **Fee account**     | The business's XLM account that pays network fees. It has no say over any customer's account       |
| **Smallest unit**   | Amounts are whole numbers. Stellar assets have 7 decimals: `"250000000"` is 25 USDC                |

## Pooled accounts (retired)

Until December 2026, a business kept all its customers' money in one smart account of its own, the _pooled account_,
and gave each customer a `W...` deposit address into it. Businesses made now have none; those that have one keep it,
and it works as it did. [Pooled accounts (retired)](pooled.md) describes it, with its [quickstart](quickstart.md),
[architecture](architecture.md) and guides.

## Where to go next

| If you want to                                    | Read                                             |
| ------------------------------------------------- | ------------------------------------------------ |
| Have customers make accounts and approve payments | [Accounts customers hold](self-custody.md)       |
| Make a business of your own                       | [Your own business](guides/your-own-business.md) |
| Look up a method or an endpoint                   | [SDK](sdk.md), [REST API](api.md)                |
| Hear about what happens                           | [Webhooks](guides/webhooks.md)                   |
| Run MuxLedger yourself                            | [Self-hosting](self-hosting.md)                  |
| Know what can go wrong, and who is trusted        | [Security](security.md)                          |
| Work on the code                                  | [Contributing](contributing.md)                  |
