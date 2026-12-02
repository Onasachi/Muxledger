# Introduction

MuxLedger gives every customer of a business their own Stellar deposit address, knows whose money is whose, and pays it
out safely. It is the back end that a business runs (or has run for it) to hold USDC, XLM and other Stellar assets for
its customers: it hands out addresses, watches the chain, keeps the books, pays out, and checks all the time that the
books and the chain agree.

> **Beta, on Testnet.** MuxLedger has not been audited and does not run on Mainnet yet. See
> [what is left before Mainnet](security.md#before-mainnet).

## Why it exists

An app that holds money for its customers on Stellar has had three ways to tell their deposits apart:

| Way                     | The trouble                                                                    |
| ----------------------- | ------------------------------------------------------------------------------ |
| An account per customer | Reserves and trustlines for every one of them, and sweeping the money together |
| One account and a memo  | People forget the memo, and a contract call cannot carry one                   |
| `M...` muxed addresses  | They exist for classic accounts (`G...`), not for smart accounts               |

Protocol 30 lets a contract address carry a 64-bit ID: a `W...` address. The network puts the ID into the event of the
payment and leaves the rest to you: handing out IDs, reading every event exactly once, keeping balances, and never
paying out twice. MuxLedger does that.

## How it works, in short

![How the money moves: customers pay their W address, the pooled account receives it, MuxLedger books it and pays out](images/architecture.png)

- The business has **one smart account** on Stellar (`C...`), the _pool_. All customers' money is in there.
- Every customer gets **an address of their own** (`W...`): the pool's address with the customer's number in it.
  Whatever is sent there arrives in the pool, and the network reports the number along with it. No memo.
- MuxLedger reads that and **credits the right customer**, a second or two after the network has accepted the payment.
- Customers **pay each other** inside the books: instantly, for free.
- When a customer wants their money, the business asks MuxLedger to **pay out** to any Stellar address. Limits on the
  chain say how much can leave at most, even if the server is stolen.
- All the time, the books are **compared with the chain**. If they differ, payouts stop until a person has looked.

[How it works](architecture.md) explains each part, and why a payout cannot be made twice.

## Who does what

| Who          | Has                                                 | Does                                                       |
| ------------ | --------------------------------------------------- | ---------------------------------------------------------- |
| **Customer** | A login at the business's app, and a `W...` address | Deposits, pays others, asks for payouts, all in that app   |
| **Business** | An API key and a webhook secret, on its own server  | Calls the API, shows balances, decides who may withdraw    |
| **Owners**   | Admin keys, offline; for instance any 2 of 3        | Set limits, change keys, move money in an emergency        |
| **Guardian** | A key that can do one thing                         | Freeze the pool                                            |
| **Operator** | The MuxLedger server, and its key in a KMS or Vault | Keeps it running. The key can pay out, within limits, only |

You, as a developer, are usually building the business's side: a few calls from its server, and a webhook handler.

## Words

| Word               | Meaning                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| **Pooled account** | The smart account (`C...`) that holds everybody's money; the pool, for short                         |
| **`W...` address** | A customer's deposit address: the pool plus their number. It is not a wallet and has no key          |
| **Ledger, books**  | The database that says how much of the pool belongs to whom                                          |
| **Available**      | What a customer can spend: their balance without what is **held** for payouts under way              |
| **Suspense**       | Money that arrived and belongs to nobody yet, for instance because it was sent to the `C...` address |
| **Smallest unit**  | Amounts are whole numbers. Stellar assets have 7 decimals: `"250000000"` is 25 USDC                  |

## Where to go next

| If you want to                             | Read                              |
| ------------------------------------------ | --------------------------------- |
| Make a deposit and a payout in ten minutes | [Quickstart](quickstart.md)       |
| Build it into an app                       | [Guides](guides/README.md)        |
| Look up a method or an endpoint            | [SDK](sdk.md), [REST API](api.md) |
| Run MuxLedger yourself                     | [Self-hosting](self-hosting.md)   |
| Know what can go wrong, and who is trusted | [Security](security.md)           |
| Work on the code                           | [Contributing](contributing.md)   |
