<!-- Copied from docs/security.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Security

MuxLedger has not been audited. An external audit of the contracts and their configuration
before Mainnet is planned and still ahead. Report vulnerabilities in
private to whoever runs the deployment.

## Accounts that customers hold

Nobody but the customer can sign for their account: not the business, not whoever runs MuxLedger, not whoever pays
its fees. Their passkeys, or their wallet, never give a key to anybody.

| Secret                     | Where                                                                            | Can do                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| A customer's passkeys      | On their devices, which they never leave                                         | Sign for that account: every payment, every backup device                                                            |
| A customer's wallet key    | In their wallet                                                                  | Everything, for a wallet account, as always                                                                          |
| `SIGN_SPONSOR_SECRET_KEY`  | Environment of the signing service                                               | Pay for deploying accounts and keeping them. No say over any                                                         |
| Fee account keys           | In the database, sealed with `SIGN_SEAL_KEY`, which only the signing service has | Spend their own XLM on fees. Hold little                                                                             |
| `SIGN_TOKEN`               | The signing service and the signing page                                         | Lets the page talk to the service                                                                                    |
| A business's allowance key | On the business's server; MuxLedger never has it                                 | Under each allowance that a customer gave and has not ended: take up to its limits, to its one address. Nothing else |

| Compromised                                                     | Worst case                                                                                                                                                                                                                                                                                                                                                                                                                | What stops it                                                                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| The signing service                                             | It cannot have a customer sign anything but what the page shows: the page checks each entry before a passkey signs it, and a new device and its verifier against the network. It can refuse to send what they signed, or hold it until it expires, and spend fee accounts' XLM on fees. At set-up it deploys the account: the page checks on the network that it is this build's account, of the customer's passkey alone | The page's check. The customer's own device, presence and verification, for every signature. A wallet shows what it signs                     |
| The signing page                                                | It serves the code that shows and checks: whoever controls it could have a customer approve another payment than the one on the page. It holds no key, and nothing is signed without the customer                                                                                                                                                                                                                         | The page on a domain of its own, in a process of its own, apart from everything else                                                          |
| The API, or an API key with `write`                             | Payments asked of customers that they did not expect; links sent to the wrong person                                                                                                                                                                                                                                                                                                                                      | The customer decides: nothing moves without them. Whoever opens a set-up link first makes that account: send links as you would sign-in links |
| A fee account key, or `SIGN_SEAL_KEY` and the database together | The XLM on the fee accounts                                                                                                                                                                                                                                                                                                                                                                                               | Keep on them what fees need                                                                                                                   |
| The sponsor key                                                 | Its XLM                                                                                                                                                                                                                                                                                                                                                                                                                   | It has no say over any account                                                                                                                |
| The database                                                    | Customer references, and account addresses, which are public anyway                                                                                                                                                                                                                                                                                                                                                       | No key of any account is in it; links are kept as hashes                                                                                      |

So customers trust whoever runs the signing page with one thing: that it shows them what they sign. The rest of this
page is of pooled accounts, which are retired ([Pooled accounts](https://github.com/Onasachi/Muxledger/blob/main/docs/pooled.md)).

## Who holds what

| Secret             | Where                                                                  | Can do                                                              |
| ------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Admin keys, m of n | With the owners of the business, offline. Never on a MuxLedger server. | Everything: limits, signers, upgrades, moving any amount            |
| Operator key       | KMS, or Vault transit. Used by the withdrawals service only.           | `transfer` of listed tokens out of the pool, within on-chain limits |
| Fee account keys   | Environment of the withdrawals service, or inside the Relayer          | Spend their own XLM on fees. Hold little.                           |
| API keys           | Hashed (SHA-256 of 256 random bits)                                    | What their scopes say, for one tenant                               |
| Webhook secrets    | Encrypted (AES-256-GCM, `MUXLEDGER_ENCRYPTION_KEY`)                    | Sign webhooks to one tenant                                         |
| `DASHBOARD_SECRET` | Environment of the dashboard                                           | Decrypt session cookies, which contain an API key                   |

The software is self-hosted. Its vendor holds no key and no funds, and cannot reach either.

## What an attacker gets

| Compromised                                                                    | Worst case                                                                                                                                                                           | What stops it                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A MuxLedger server, completely                                                 | One rolling window of payouts per payout rule, and another as each one passes, until somebody freezes the account. Authorizations signed meanwhile stay valid for up to half a year. | On-chain limits. Any one guardian can freeze. Afterwards the key has to leave every rule. An unexpected outflow alerts, unless the attacker controls that too: alert on chain events from somewhere else.                                                                                                                       |
| The operator key                                                               | The same                                                                                                                                                                             | The breaker trips at the first transfer MuxLedger did not send. Admins remove the signer.                                                                                                                                                                                                                                       |
| The ingestor, completely                                                       | Invented balances until the next reconciliation, webhooks that are not true, and payouts that stop                                                                                   | Payouts wait for the reconciler, which looks at the chain itself and compares every event, and what it spent. The database accepts no entry without what it follows from, nothing that happened without all of its entries, and no event for a ledger that was compared. Only the API and the command line can resume payouts.  |
| The API, completely                                                            | Payouts and transfers out of any customer's balance, up to the limits. Answers and webhooks that are not true, also to requests that will be made later.                             | The limits. A payout goes where it says and nowhere else. It cannot create money, choose nonces or deposit addresses, act in somebody else's name, keep a true webhook from being sent or say that it was, nor resume while the books are wrong.                                                                                |
| The database, writing                                                          | False balances, which a following payout can turn into one window of real money                                                                                                      | The same limits, and reconciliation. `verify` re-derives every balance and its reasons, and compares with an earlier digest.                                                                                                                                                                                                    |
| The database, reading                                                          | Customer references, addresses, balances. Signed authorizations that are still valid, which pay only who was going to be paid anyway.                                                | Keys and webhook secrets are not in there in usable form                                                                                                                                                                                                                                                                        |
| An API key with `withdraw`                                                     | Payouts from customers' balances, up to the limits. It can also resume after the breaker tripped.                                                                                    | Scopes, limits, and giving that scope to one backend only                                                                                                                                                                                                                                                                       |
| An API key with `write`                                                        | Moving balances between customers                                                                                                                                                    | It cannot pay out                                                                                                                                                                                                                                                                                                               |
| An API key with `read`                                                         | What that tenant's customers own                                                                                                                                                     |                                                                                                                                                                                                                                                                                                                                 |
| The RPC that serves events, inventing a deposit, or giving it to somebody else | Wrong balances until the next reconciliation. Nothing is paid out of them.                                                                                                           | No payout is signed before the books equalled the chain, and every event in them was the one that `RECONCILE_RPC_URL` has, up to the last movement before it was requested. Without that setting, one RPC can lie about both. What `BACKFILL_RPC_URL` has served is compared with `RECONCILE_BACKFILL_RPC_URL`, or by somebody. |
| The RPC that serves events, leaving some out                                   | Deposits are late, payouts freeze                                                                                                                                                    | The same comparison. A second signature also needs the chain's word that the nonce was not spent.                                                                                                                                                                                                                               |
| The Relayer                                                                    | Delays, and knowing payouts in advance                                                                                                                                               | It sees signed authorizations, which can only do what they say. Naming one in another transaction does not pass that off as the payout: only what was spent counts.                                                                                                                                                             |
| A webhook endpoint                                                             | Reading that tenant's events                                                                                                                                                         | Signatures stop forgeries                                                                                                                                                                                                                                                                                                       |
| Fewer admins than the threshold                                                | Nothing                                                                                                                                                                              | m of n                                                                                                                                                                                                                                                                                                                          |
| A guardian                                                                     | Payouts stop until the admins unfreeze                                                                                                                                               | It can do nothing else                                                                                                                                                                                                                                                                                                          |

Pick limits with the first row in mind: **the rolling limit is what you are prepared to lose.**
Below it, keep what a day of payouts needs. Above it, keep nothing that has to move quickly.

## On-chain rules

| Rule | Applies to         | Signed by | Enforces                                                                                                         |
| ---- | ------------------ | --------- | ---------------------------------------------------------------------------------------------------------------- |
| 0    | Anything           | Admins    | m of n. Cannot be removed, expire, or lose its policy; the admins can always reach the threshold.                |
| 1..n | Calls to one token | Operator  | `transfer` only, from the pool only, per transfer and per rolling window, optionally to listed destinations only |

Every other call fails for the operator key: `approve`, `burn`, `transfer_from`, changing rules,
upgrading, other tokens. Rules are read from the chain, never from configuration.

## Payouts

Described in [architecture.md](architecture.md). What matters for security:

- Every withdrawal has one nonce, and every signature for it uses that nonce. The chain spends it once.
- A signature is stored before it is used, and matched to what happened by that nonce, whoever
  submitted it.
- A payout is confirmed by an event on the chain and by nothing else; the database insists, and that it
  was debited.
- Money that a signature can still move is never promised twice. The database demands evidence for
  giving up on a signature: the chain's word, or somebody's name.
- Nothing is signed, and nothing given up on, unless the books were found right within less time than the
  chain remembers a nonce. A database that has forgotten what it paid finds out first.
- Nothing resumes by itself after the breaker trips. It takes somebody with the `withdraw` scope, or the
  command line, who says which pause they have seen. While the books are wrong, or more is promised to
  customers than there is, only the command line. The services that can trip the breaker have no right to
  reset it.
- What never came is not paid out because somebody bears it. Whoever spent it owes it until they have paid it
  back, and as many of their payouts that were open then as it takes are not made: the last that were asked for,
  and others if one of those was made after all. Nothing is borne by accident, or by a balance that happens to be
  there.
- A payout fails only in a database that has been reading the chain all the time, or in which both whoever signs
  and whoever compares have noticed since how far the chain was when that went on.

## Limits of this software

- **Tenants share a database.** They are separated by every query and by composite foreign
  keys, not by database roles. Run separate deployments for businesses that must not trust
  each other's operators.
- **Whoever can write to the database is trusted** up to the on-chain limits. Each service has a role that can
  neither change nor remove an entry, nor switch off triggers, and that can do what that service does and
  no more. What it writes has bounds, so that nobody who reads it runs out of memory. (Whoever has the role of
  the API can still ask for payouts out of every customer's balance, whoever has the operator key can sign them, up
  to the on-chain limits, and whoever has any role can fill the disk.) The rules go by who has connected, so
  services connect as these roles, not as members of them. Give nobody else a writing one. What somebody leaves
  behind who had one, the runbook takes back: see
  [operations.md](https://github.com/Onasachi/Muxledger/blob/main/docs/operations.md#somebody-had-one-of-the-services).
- **Reconciliation sees the chain.** It proves that the pool holds what all customers together should
  own, and that every deposit was for the customer who was credited. What happens between customers, the
  chain does not know: transfers and assignments are as right as whoever asked for them.
- **Issuers have power** over their assets: they can freeze a trustline or claw back. Holdings of a
  contract are no exception. A clawback is booked and alerted, and then somebody has to
  decide who bears it.
- **Anyone can spend our time.** Sending dust to deposit addresses costs the sender a network
  fee and costs us a row and a webhook. There is no minimum deposit.
- **Personal data.** `external_ref` is yours to choose. Use an opaque ID. Nothing about customers
  is written to the chain except the number in their address.

## Before Mainnet

1. External audit of `contracts/` and of the deployed configuration (`account show`).
2. Operator key in a KMS or Vault, with `sign` as its only permission, for the withdrawals
   service only. A key in an environment variable is refused on Mainnet.
3. Admin keys on hardware, held by different people, in different places. Practise an admin
   operation (`admin build`, `sign`, `submit`) before you need one.
4. Limits set, read back from the chain with `account show`, and written down.
5. `RECONCILE_RPC_URL` and `BACKFILL_RPC_URL` at providers other than `STELLAR_RPC_URL`, and
   `RECONCILE_BACKFILL_RPC_URL` at another one than `BACKFILL_RPC_URL`, if there is one.
6. TLS in front of the API and the dashboard. Neither is reachable from the internet unless it
   must be; the dashboard is behind a VPN or an access proxy. Only `/pay` is for strangers.
7. Alerts from [operations.md](https://github.com/Onasachi/Muxledger/blob/main/docs/operations.md), delivered to somebody who is awake.
8. Backups, and one restore that was actually tried.
9. A soak on Testnet (`pnpm soak`), then a pilot with limits that would not hurt.
10. For accounts that customers hold: the signing page's checks in the audit (`checkPasskeyApproval` and
    `checkNewAccount` in `packages/stellar`): customers rely on them. A new account is checked in the browser tab that
    made its passkey; a customer who closes it before the account is made is not told.

## How this was tested

See [testing.md](https://github.com/Onasachi/Muxledger/blob/main/docs/testing.md). In particular: a thief lands a customer's signed payout first, or lets
another authorization ride along with it; a worker dies between signing and sending; answers get lost;
the RPC drops, repeats, hides or invents events, gives deposits to somebody else, makes up events that
cancel out, names somebody else's payout, and hides a lost payout behind a lost deposit; somebody takes over a
service and its database role; an operator undoes the wrong thing; an old backup is started; the issuer claws
back; the operator key is used behind MuxLedger's back; admins try
to lock the account. After each, the books must equal the chain.

Eleven reviews of the code by the same kind of author that wrote it found what is fixed here. Each of the last
seven found that what had come before was not enough, the last of them one way to lose money, which took an old
disk and an RPC that lies at the same time. That is not an audit.
