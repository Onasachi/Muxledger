<!-- Copied from docs/wallets.md by apps/docs/scripts/skill.mjs. Edit that page, then run `pnpm --filter @muxledger/docs skill`. -->

# Who can pay a `W...` address

> **Pooled accounts, retired.** This page is for a business with a pooled account, made before December 2026.
> A business made now has none: its customers hold their own accounts ([Accounts customers hold](self-custody.md)).
> [What changed](https://bitbucket.org/crackedstudios/muxledger/src/main/docs/pooled.md).

Protocol 30 went live on Mainnet on 23 November 2026. Support is young: ask your customers'
wallets, and expect this list to be out of date.

| Wallet                                         | Sends to `W...`                     | Checked 29 November 2026                                                                                                                     |
| ---------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Varial, until October 2026 Freighter (browser) | Yes, from 5.52.0 (7 November 2026)  | [Pull request 3047](https://github.com/stellar/freighter/pull/3047), in the notes of that release. The deposits on Testnet were made with it |
| Varial, until October 2026 Freighter (mobile)  | Yes, from 1.29.30 (7 November 2026) | [Pull request 1036](https://github.com/stellar/freighter-mobile/pull/1036), in the notes of that release. Not tried on a phone               |
| LOBSTR, xBull, Albedo, hardware wallets        | Not known                           | Nothing published was found                                                                                                                  |
| Exchanges                                      | Not known; assume not               | Nothing published was found                                                                                                                  |

"Yes" means the code is in the release. It was not tried by hand in each wallet.

Any program built on `@stellar/stellar-sdk` 17.4.0 or later can call `transfer` with a `W...`
destination.

## When a wallet refuses

**The hosted pay page.** Set `PUBLIC_PAY=true` and send payers to
`https://<dashboard>/pay/<W address>`. The page builds the transfer, their wallet signs it as it
would any contract call, and the network does the rest. It needs a wallet that can
read a transaction with a `W...` address in it: one that was built on an SDK from before Protocol 30 shows an
error instead. So it helps where the send screen does not take `W...`, and it fills in asset and amount; it does not
help a wallet that is out of date. It currently connects to Varial (Freighter); the
payment is a plain transaction, so adding another wallet is a matter of its connector.

**The plain `C...` address.** A wallet that can pay contracts but not `W...` can pay the pooled
account directly. The payment carries no ID, so it lands in suspense, you get
`deposit.suspense`, and somebody assigns it. Workable for a few, not as a habit. Ask for the
transaction hash.

**Exchanges** usually send classic payments, which cannot reach a contract at all. Customers
withdraw to their own account first. Nothing is lost: such a payment fails, it does not go
astray.

## What does not work, by design

- **A memo.** Contracts do not see transaction memos. The ID in the address replaces it.
- **The `M...` form.** It exists for accounts (`G...`), not for contracts.
- **Classic payment operations**, claimable balances and path payments to a contract.
- **Tokens that are not Stellar assets.** A third-party token may ignore the ID, or not accept
  `W...`. Only Stellar Asset Contracts can be listed.

## Telling customers

- The address is theirs for good and works for every asset you listed, and only for those.
- Sending an asset you did not list does not credit anything. You can see it under
  _Suspense_ in the dashboard.
- One mistyped character is caught by the checksum.
