<!-- Copied from docs/self-custody.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Accounts that customers hold

Each of your customers can have an account on Stellar that only they control. They make it themselves, on MuxLedger's
signing page, with a passkey or with their own Stellar wallet. Nobody else can move what it holds: not you, not
MuxLedger, and not whoever pays its fees. You ask; they approve.

This is how a business made now works: it has no pooled account. A business that has one, made before December 2026,
keeps it, and can offer these accounts to its customers as well ([Pooled accounts](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md)). Test networks only,
for now.

## Who holds which key

| Key                       | Where it is                                                                                    | What it can do                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| The customer's passkey    | On their phone, laptop or security key. It never leaves it, and the signing page never sees it | Signs for their account, with their face, fingerprint or PIN: every payment, and every device they add    |
| A backup device's passkey | On the other device                                                                            | The same, once a passkey that the account has already approved it                                         |
| The customer's wallet key | In their wallet (Varial, called Freighter until October 2026)                                  | For a wallet account: everything, as it always could. Their wallet's own account is their account here    |
| Your API key              | On your server                                                                                 | Asks for accounts, payments and backup devices, and reads them. Moves nothing                             |
| Your fee account's key    | On the server of whoever runs MuxLedger, sealed                                                | Pays the network fees of what your customers do, with the XLM that you put on it. No say over any account |
| The sponsor key           | On the server of whoever runs MuxLedger                                                        | Deploys the verifier that accounts use, and keeps accounts from being archived. No say over any account   |

A passkey account is a smart account whose only signers are the customer's passkeys: any one of them signs, and there
is no other rule, no operator and no guardian. A passkey signer names the domain of the signing page, and the account
refuses a signature that the passkey made anywhere else, so no other website can have the customer sign for it,
yours included (`contracts/webauthn-verifier`).

## How it goes

1. Your server asks for an account: `POST /v1/accounts` with your own ID of the customer. The answer has the account,
   which waits for the customer, and a link to the signing page.
2. You send the customer to the link. They choose a passkey, or connect their wallet. A passkey account is deployed
   on the network there and then; the sponsor pays for it. You get `account.ready`, with its address.
3. Anybody can pay into the account. Give your customer their **address**, `deposit_address`: their account with
   their number at your business, `W...` for a passkey account (its `C...` and the number, Protocol 30), `M...` for a
   wallet (its `G...` and the number). What is paid there arrives in their own account; so does what is paid to the
   account's own address. You get `deposit.received` for what arrives, of the assets that your business lists, with
   `to_muxed_id` saying which number was paid, and `GET /v1/accounts/:id/balances` says what it holds.
4. Your server asks for a payment out of it: `POST /v1/accounts/:id/payments`, with what, how much and where to. The
   answer has a link. The customer sees exactly that on the signing page, and approves it, or declines it. You get
   `payment.confirmed`, `payment.declined` or `payment.failed`.
5. Right after a passkey account is made, the signing page offers a backup device. You can send a link for one at any
   time: `POST /v1/accounts/:id/device-links`. The customer makes a passkey on the new device and approves it with a
   passkey that the account has already. You get `device.added`.

A link works once, and for a while: a set-up link for 7 days, a payment link for an hour, a device link for a day,
unless you say otherwise (`expires_in`, in seconds). It is in the answer to the call that made it and nowhere else:
MuxLedger keeps only a hash of its secret, and a repeated call (with the same `Idempotency-Key`) answers without it.
Whoever has a set-up link decides who controls the account, so send it only to the customer, as you would a sign-in
link.

## The address that a customer is given

Every account has a number at its business, `muxed_id`, given when the business asks for it and never changed:
sequential, with a random tail, as the customers of pooled accounts had. With it, the account's own address gives the
address that you give your customer, `deposit_address`:

| The account       | Its address              | The customer's address            |
| ----------------- | ------------------------ | --------------------------------- |
| A passkey account | `C...`, a contract       | `W...`: the `C...` and the number |
| A wallet's        | `G...`, the wallet's own | `M...`: the `G...` and the number |

A `W...` or `M...` address is not another account: it is the same one, with the number on it. The network takes what
is paid there to the account, and says the number; MuxLedger reports it as `to_muxed_id`. Wallets that know Protocol
30 can pay a `W...` address; most can pay an `M...` address. The account's own address works as well, without a
number.

## Who pays the fees

You choose: your business, or your customers. `PATCH /v1/fee-account` with `{"paid_by": "business"}` (the
default) or `{"paid_by": "customer"}`.

| What a customer does        | `business` pays    | `customer` pays                                                                                      |
| --------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- |
| Makes an account            | You                | You: before they have an account, there is nothing to pay with                                       |
| Adds a backup device        | You                | You: it is what keeps their money theirs                                                             |
| Pays from a passkey account | You                | They pay it back in XLM from their account, in the same approval, to your fee account, which sent it |
| Pays from their wallet      | You, in a fee bump | Their wallet pays its own fee, as with any transaction                                               |

Your business has a fee account of its own, made for it within a minute: `GET /v1/fee-account` says its address,
how much XLM it has, and who pays. Making a passkey account costs about 1 XLM (most of it rent for its storage),
and a payment a fraction of one: about 0.03 XLM on Testnet. On Testnet the fee account gets 10,000 XLM by
itself; elsewhere, you send it XLM. When your customers pay, keep a little on it all the same: it sends their
payments, and is paid back in the same transaction. A passkey customer is shown the fee before they approve,
and needs that much XLM in their account; the page tells them if they do not have it.

When the fee account holds less than 50 XLM you get `fees.low`, once a day. When it cannot pay at all, nothing is
signed: the customer is told that you cannot pay the network's fee right now, and the link still works for when
you can. It can pay fees, and nothing else: it has no say over any account, and what is on it is yours.

A passkey payment that its customer pays the fee of goes through a fee forwarder (`contracts/fee-forwarder`): one
approval covers the payment and the fee back, and neither happens without the other. It holds nothing, has no
admin and keeps no state.

## The API

| Method | Path                            | Scope |                                                                                                                                    |
| ------ | ------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/v1/accounts`                  | write | `{"external_ref", "return_url"?, "expires_in"?}`: the account, and its set-up link                                                 |
| GET    | `/v1/accounts`                  | read  | List; filter with `external_ref`, `kind` (`passkey`, `wallet` or `none`)                                                           |
| GET    | `/v1/accounts/:id`              | read  | `status` is `waiting_for_customer`, then `ready`; `kind`, `address`, `deposit_address` and `muxed_id`                              |
| GET    | `/v1/accounts/:id/balances`     | read  | What it holds of each asset that you list, read from the network now. `trustline: false`: a wallet that cannot hold that asset yet |
| GET    | `/v1/accounts/:id/deposits`     | read  | What arrived, newest first: the same as the `deposit.received` webhooks                                                            |
| POST   | `/v1/accounts/:id/set-up-links` | write | A new set-up link, when the first one expired                                                                                      |
| POST   | `/v1/accounts/:id/device-links` | write | A link to add a backup device to a passkey account                                                                                 |
| POST   | `/v1/accounts/:id/payments`     | write | `{"asset", "amount", "destination", "return_url"?, "expires_in"?}`                                                                 |
| GET    | `/v1/payments`                  | read  | List; filter with `account_id`                                                                                                     |
| GET    | `/v1/payments/:id`              | read  | `waiting`, `submitted`, `confirmed`, `failed`, `declined`, `cancelled` or `expired`                                                |
| POST   | `/v1/payments/:id/cancel`       | write | Calls off a payment that still waits. What the customer did stands                                                                 |
| GET    | `/v1/fee-account`               | read  | Your fee account: `address`, and `balance` in stroops of XLM                                                                       |
| PATCH  | `/v1/fee-account`               | write | `{"paid_by": "business" \| "customer"}`: who pays the network fees of payments                                                     |

`return_url` is where the signing page sends the customer back to: `https://`, or `http://localhost` while you build.
Amounts are strings of digits in the asset's smallest unit, as everywhere in this API.

```sh
curl -X POST "$MUXLEDGER_URL/v1/accounts" \
  -H "authorization: Bearer $MUXLEDGER_API_KEY" -H "idempotency-key: account-ada" \
  -H "content-type: application/json" \
  -d '{"external_ref": "ada", "return_url": "https://shop.example/welcome"}'
```

```json
{
  "account": {
    "account_id": "fef46082-a76b-45b5-9315-7999199dd326",
    "external_ref": "ada",
    "status": "waiting_for_customer",
    "kind": null,
    "address": null,
    "deposit_address": null,
    "muxed_id": "1000000042",
    "set_up_at": null,
    "created_at": "2026-12-03T13:30:01.458Z"
  },
  "set_up": {
    "request_id": "e58f0916-980a-4948-b466-163f261f7ff8",
    "kind": "set_up",
    "account_id": "fef46082-a76b-45b5-9315-7999199dd326",
    "status": "waiting",
    "url": "https://sign.example.com/s/…",
    "return_url": "https://shop.example/welcome",
    "expires_at": "2026-12-10T13:30:01.458Z",
    "created_at": "2026-12-03T13:30:01.458Z"
  }
}
```

### Webhooks

| Type                | When                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `account.ready`     | The customer made their account: `account.kind`, `account.address`, `account.deposit_address`              |
| `payment.confirmed` | A payment that the customer approved landed: `payment.tx_hash`                                             |
| `payment.failed`    | It will not happen, and nothing moved: `payment.error`                                                     |
| `payment.declined`  | The customer said no                                                                                       |
| `device.added`      | A backup device signs for the account now: `passkeys`, how many do                                         |
| `deposit.received`  | Something arrived in a customer's account: `deposit.amount`, `asset`, `from` (null when minted), `tx_hash` |
| `fees.low`          | Your fee account holds less than 50 XLM: `fee_account.address`, `spendable`                                |

They are signed and retried like every webhook ([guides/webhooks.md](webhooks.md)), and each has the ID of
the request as its subject: a repeated one has the same `id`.

## What the signing service checks

What the browser hands over is never taken on trust. Before anything is deployed or sent, the signing service checks
that a passkey was made, or signed, for the signing page's domain, on that page, for the challenge that it gave out,
with the customer present and verified; that the passkey signs for the account on the network; and, for a wallet,
that the signature is of exactly the message or transaction that it prepared, by the account's own key. It then
sends what was signed, once: a request is written down as submitted before anything is sent, and nothing is
prepared for it again. Whether it landed, the network says.

It connects as a database role of its own, `muxledger_sign`. The database lets the API ask, and call off what
waits; it lets the signing service see through what customers did, and ask for nothing but a backup device, for an
hour, on the page where an account was just made. A request only goes forward, and what was signed stays. Tested in
`test/db/self-custody.test.ts`, and on Testnet in `test/integration/signing.test.ts`.

## What the signing page checks

A passkey signs a digest of what the signing service prepared, and shows nothing of it. So before it asks a passkey,
the signing page checks, in a process of its own, that what is to be signed is exactly what it shows: the payment, from
this account, of this asset and amount to this address, and no more than the network fee shown, paid back in XLM; for a
backup device, the passkey that the browser has just made, for this page's domain, with the verifier that the
account's passkeys have on the network, which it reads itself. The challenge has to be the digest of exactly that, on
this network. A wallet's transaction is checked as well, though the wallet shows it too. Whatever differs, nothing is
signed, and the customer is told (`checkPasskeyApproval` in `packages/stellar`, `apps/dashboard/lib/sign-check.ts`).

After a set-up with a passkey, the customer has signed nothing: the signing service deployed the account. So the page
reads the new account on the network, in the tab that made the passkey: it has to run this build's account code, with
one rule, its owner's, whose only signer is that passkey, checked by this build's WebAuthn verifier, under this build's
threshold policy at one signature, and no guardian (`checkNewAccount`). The page says that it checked, or tells the
customer not to use the account, and offers no backup device for it. A wallet's account is the wallet's own, and the
page checks that it is.

So the signing service alone cannot change what a customer approves, nor give them an account that is not theirs. The signing page itself is code that whoever runs
MuxLedger serves: it is what customers trust ([Security](security.md#accounts-that-customers-hold)). It holds no key
and sees only signatures.

## Run it

1. The role. Set `SIGN_DB_PASSWORD` before Postgres starts for the first time. On a database from before, run
   `deploy/postgres-roles.sh` once (its first lines say how), then `migrate`.
2. The settings, in `deploy/.env`: `SIGN_TOKEN` (32 random bytes or more), `SIGN_SPONSOR_SECRET_KEY` (an `S...` key
   with some XLM, and nothing else), `SIGN_SEAL_KEY` (32 random bytes, which seal the keys of fee accounts: back it
   up apart from the database), and `SIGNING_PAGE_URL`. On a test network, new fee accounts get XLM from its
   friendbot (`SIGN_FRIENDBOT_URL`, `none` to turn that off).
3. `SIGNING_PAGE_URL` is a domain of its own, `https://` with no path: `https://sign.example.com`. Customers'
   passkeys belong to that domain, so it never changes once a customer has used it. Point it at the `sign-page`
   service (`SIGN_PAGE_BIND`, port 3002 by default) from your TLS proxy. The API uses the same setting to make links.
   The page reads the network itself (`STELLAR_RPC_URL`), to check backup devices.
4. `docker compose --profile sign up -d`. The `sign` service has no port outside: only the signing page talks to it.

## Kept from being archived

Stellar archives what nobody pays to keep. Every six hours the signing service extends the passkey accounts made
here, and the verifier and policy that they use, that have less than a month left, by four months; the sponsor
key pays. An account that was archived all the same keeps its money: the next transaction restores it, at a fee.

## In the dashboard and the SDK

The dashboard shows a business's accounts, their balances and deposits, its payments and its fee account, and asks
for links from there. The SDK has `mux.accounts`, `mux.payments` (with `waitFor`) and `mux.feeAccount`: see
[SDK](sdk.md).

## Not yet

- What arrived before the watch first ran on a server is not reported: it starts from then.
- Test networks only.
