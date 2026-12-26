# Checkout: pay links on Stellar

**Made for Stellar Hacks: Full Orbit** (14 to 29 December 2026). Everything in this folder was written during the
hackathon. It is built on MuxLedger, the rest of this repository, which existed before:
`git diff hackathon-start..main` shows exactly what was added.

A shop, a freelancer or a stall makes a **link for an amount** of XLM or USDC and shares it. Whoever opens it pays it
in a minute, **without a wallet if they have none**. The money lands **in the shop's own account**, which only the
shop controls, and the shop sees it paid within seconds. Nobody holds the money on the way: not this app, and not
MuxLedger.

> **Testnet only, and not audited.** Shops and links are kept in a file, because this is a demo.

## Why it is new on Stellar

**Every link has its own address: the shop's account with a number of its own.** Since Protocol 30 ("Bell", November
2026), a smart account can be paid at a muxed address too (`W...`, as a classic account has `M...`). Checkout gives
each link a random 64-bit number, and the link's address is the shop's account with that number. So:

- What is paid **arrives straight in the shop's account**. There is no escrow, no pooled account, and nothing to sweep.
- The network itself says **which link** a payment was for. No memo, which wallets forget and exchanges mangle; no
  amount matching.
- A link is just an address: **any wallet** that sends to `W...` addresses can pay it, from a QR code.

**Paying needs no wallet.** Somebody without one makes an account of their own with a passkey (their face,
fingerprint or PIN) on MuxLedger's signing page, in the middle of paying. Only their passkeys can sign for it. They
approve the exact payment there, and they can come back to that account later.

**Subscriptions without handing over the money.** A link can be paid every hour, day, week or 30 days. The subscriber
approves once, with their passkey, a rule on their own account: Checkout's key may take up to this amount in each
period, paid only to this shop. Their account on Stellar enforces it at every payment (more, sooner, to anybody else,
or after they end it is refused), so Checkout never holds their money or a key that can do anything else. They end it
on the pay page, and the rule is taken off their account.

## Who it is for

People who sell small things and want to be paid in dollars or XLM without a payment processor holding their money:
freelancers sending an invoice, a stall with a price tag, a club collecting dues, a creator selling a file. And their
customers, most of whom have never had a Stellar wallet.

## How it works

```
 Shop                         Checkout (this app)                 MuxLedger                  Stellar
  | makes its account ---------> asks for one -------------------> signing page: passkey ---> smart account C...
  | makes a link (25 XLM) -----> number n, address W = C + n
  | shares /p/<link>
                     Customer opens the link, and pays one of three ways:
  1. a passkey  ---------------> asks for their account, test XLM --> signing page: approve --> transfer to W
  2. Varial     ---------------> writes the transfer; the wallet signs it; sends only that ----> transfer to W
  3. any wallet, from the QR code of W ---------------------------------------------------------> transfer to W
                                                                     deposit to C, number n
  | sees PAID  <---------------- matches n to its link <------------- webhook, or read every 10 s
```

| What                                                                                                                  | Where                                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A link's address: the shop's account with its number (`W...` or `M...`)                                               | [`src/links.ts`](src/links.ts)                                                           |
| Shops, links, paying with a passkey, matching what arrived to its link                                                | [`src/checkout.ts`](src/checkout.ts)                                                     |
| Paying from Varial: the server writes it, the wallet signs, the server checks it is the same transaction and sends it | [`src/wallet.ts`](src/wallet.ts), [`browser/wallet.js`](browser/wallet.js)               |
| The HTTP server: sessions, limits, a strict content security policy                                                   | [`src/server.ts`](src/server.ts)                                                         |
| The pages                                                                                                             | [`public/shop.js`](public/shop.js), [`public/pay.js`](public/pay.js)                     |
| Subscriptions: taking each period's payment within what the subscriber allowed                                        | [`src/collector.ts`](src/collector.ts), [`src/checkout.ts`](src/checkout.ts)             |
| Tests, against a fake MuxLedger                                                                                       | [`src/checkout.test.ts`](src/checkout.test.ts), [`src/links.test.ts`](src/links.test.ts) |

What MuxLedger already did, and Checkout uses: accounts that customers hold (passkey smart accounts and wallets), the
signing page, payments that the holder approves, network fees paid by the business, deposits read from the network
with the number they were paid at, signed webhooks, and the SDK
([`@muxledger/sdk`](https://www.npmjs.com/package/@muxledger/sdk)).

## How to run

### Try it

**https://checkout.5-222-2-40.sslip.io**, on Testnet, next to the hosted MuxLedger. A demo video of it:
https://youtu.be/YGD3N0jDXAE.

1. Sign up as a shop (any name and password), and make your account with a passkey.
2. Make a link, say 5 XLM, and open it in another browser or on your phone.
3. Pay it with a passkey: you get 50 test XLM once. Or pay it from Varial on Testnet, or from any wallet by the
   address. Both pages say paid within seconds.
4. For a subscription, choose "A subscription, paid every hour" when you make the link. Subscribe with a passkey,
   allow it on the signing page, and the first payment is taken at once. End it on the pay page.

It runs from [`deploy/docker-compose.checkout.yml`](../../deploy/docker-compose.checkout.yml) and the `checkout`
stage of [`deploy/Dockerfile`](../../deploy/Dockerfile).

### Tests

```sh
pnpm install && pnpm vitest run --project unit apps/checkout
```

29 tests. Subscriptions: allowed once, the first payment at once and then one each period, not enough left in the
period, a refused payment, stopped by the shop or ended by the subscriber, a rule taken off the account. And: link addresses and numbers; a shop's account and links; payments matched by number, once, with the wrong
asset or a part not counted; found without a webhook; webhooks believed only when signed; paying with a passkey
(account first, test XLM once, the exact payment, the same click is one payment); paying from a wallet (only the
transaction this app wrote, once); pages and other sites.

### On your machine

It needs a MuxLedger with a signing page ([Accounts customers hold](../../docs/self-custody.md#run-it)), and the API key
of a business there (`read,write`). Then, from the repository's root:

```sh
pnpm install
MUXLEDGER_URL=https://... MUXLEDGER_API_KEY=mxl_... CHECKOUT_SECRET=$(openssl rand -hex 32) \
  CHECKOUT_INSECURE_COOKIE=true pnpm --filter @muxledger/checkout dev
```

and open http://localhost:4100.

| Variable                                                    |                                                                                                               |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `MUXLEDGER_URL`, `MUXLEDGER_API_KEY`                        | The API, and the key of the business                                                                          |
| `MUXLEDGER_WEBHOOK_SECRET`                                  | `whsec_...`. Without it, payments are seen within `CHECKOUT_SYNC_SECONDS` (10) instead of at once             |
| `CHECKOUT_SECRET`                                           | 32 characters or more. Signs sessions                                                                         |
| `CHECKOUT_URL`                                              | Where browsers reach this app: links and the signing page lead here. `http://localhost:4100` by default       |
| `CHECKOUT_GIFT`, `CHECKOUT_GIFT_SECRET`                     | Test XLM that somebody paying with a passkey may have once (`50`), and the Testnet key (`S...`) it comes from |
| `CHECKOUT_COLLECTOR_SECRET`                                 | The Testnet key (`S...`) that takes subscription payments. Without it, there are no subscriptions             |
| `CHECKOUT_INVITE`                                           | A code that a shop has to know to sign up. Without it, every shop can                                         |
| `CHECKOUT_FILE`                                             | Where shops and links are kept. `checkout.json` by default                                                    |
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE`             | Testnet by default                                                                                            |
| `CHECKOUT_EXPLORER_URL`                                     | Where transactions are looked up. stellar.expert on Testnet by default                                        |
| `PORT`, `HOST`, `TRUST_PROXY=1`, `CHECKOUT_INSECURE_COOKIE` | 4100, 0.0.0.0; behind one proxy; only without TLS, on your own machine                                        |

## On Testnet

Walked through on 17 December 2026 against the hosted MuxLedger, in headless Chrome with stand-in passkeys (a
virtual authenticator) and a local key standing in for Varial:

| What                                                                                                        | On Stellar Testnet                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The shop's passkey account                                                                                  | [`CCQ2Z4I5…57U4VP7`](https://stellar.expert/explorer/testnet/contract/CCQ2Z4I5JE7ICSAI76NDWGYSPH3UK5GT5ZVAFYCMU3UFPKHJQ57U4VP7)                                                                                                                        |
| On the live site, 24 December: a customer with no wallet pays a 5 XLM link, and the webhook says so at once | [`7f942008…`](https://stellar.expert/explorer/testnet/tx/7f942008ad5b03035e014c3c080617fd9d063853b589a5a7cad4c43f56c53a5f): paid 1 second after the customer came back from approving                                                                  |
| The same on 17 December, on a laptop, without a webhook                                                     | [`8fd2bc04…`](https://stellar.expert/explorer/testnet/tx/8fd2bc0411204fc9e8207c0fac8f5e3ff7010d468225fcb718a771176cc09819): both pages said paid within 15 seconds                                                                                     |
| On the live site, 26 December, by hand on a phone with real passkeys: a 5 XLM link paid with a passkey      | [`9519063c…`](https://stellar.expert/explorer/testnet/tx/9519063cc7fba4a89c7dbb4750219b37cef9dd1bc8cdd4a3e366978c19b5094f)                                                                                                                             |
| The same day, by hand: a 2 XLM hourly subscription allowed, and its first payment one second later          | [`c38700ac…`](https://stellar.expert/explorer/testnet/tx/c38700acb725a2bb4cac37c18b82582dd5c80d0f7001f1f1522afe3c8d9acbc4), [`ab30254d…`](https://stellar.expert/explorer/testnet/tx/ab30254d94e43014a32ee233d14752232ed81a53b3811fc4d280725e2d1a585f) |
| Its second payment, taken by itself an hour later                                                           | [`b38f450b…`](https://stellar.expert/explorer/testnet/tx/b38f450bb549e6a0806cf57797cd493e19a2e99efb88ef391445710e77287d61)                                                                                                                             |
| On the live site, 24 December: a 2 XLM hourly subscription. The customer allows it with a passkey           | [`cd16569c…`](https://stellar.expert/explorer/testnet/tx/cd16569c618e84c19d1a49265d3e92a46feec004eb95e0ab3853ebd0438337f9): the rule added to their own account                                                                                        |
| The first payment, taken by Checkout's key within that rule, 2 seconds after it was allowed                 | [`a1a0df52…`](https://stellar.expert/explorer/testnet/tx/a1a0df527753ad6963b41223926191c72439f07bc76bb68fcc926ce362f66685)                                                                                                                             |
| The customer ends it: the rule is taken off their account                                                   | [`75541929…`](https://stellar.expert/explorer/testnet/tx/755419299bd3e3e921de20ad822cc305b9e11e017fdd8e6c6f05b294a5beb435)                                                                                                                             |
| A 2.50 XLM price tag, paid twice from a wallet                                                              | [`e11ff1c8…`](https://stellar.expert/explorer/testnet/tx/e11ff1c86bc716d12c7b46e3e5b92e3745355963635d3bc8b7f679cde49693d3), [`fdc86e33…`](https://stellar.expert/explorer/testnet/tx/fdc86e33c8c5f1d12a4a4a5f9d7ed93cffebc17cb8e6064ba677055c2859f045) |
| The assets' contracts                                                                                       | XLM `CDLZFC3S…HHGCYSC`, USDC `CBIELTK6…HMXQDAMA` (issuer `GBBD47IF…FLA5`)                                                                                                                                                                              |

## What is not done

- **Varial itself** was not clicked through: the wallet path was tested with a local key signing exactly what the
  server wrote, which is what Varial signs. Other wallets pay by the address and its QR code.
- **USDC** links work the same way, but nobody gets test USDC here: a customer paying with a passkey has to send it
  to their account first.
- A file instead of a database; no e-mail, no refunds, no receipts by e-mail.
