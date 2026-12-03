# Your own business, with a wallet

Where a MuxLedger server offers it, you sign in to its dashboard with a Stellar wallet and make a business yourself:
nobody has to set it up for you. For now that is on Testnet, and the first time takes an invitation code from whoever
runs the server.

## Sign in

1. Add Varial (called Freighter until October 2026) to your browser. Any account of it will do; it needs no funds.
2. Open the dashboard. The first time, type your invitation code (none yet? **Ask for one** on the sign-in page).
   Then choose **Sign in with Varial (Freighter)**.
3. Your wallet shows a message: _Sign in to the MuxLedger dashboard_, your account, and a one-time code. Signing it
   sends no transaction and costs nothing. The signature is good for five minutes, and once.

## Make a business

On **Your businesses**, give it a name and make it. About a minute later it has:

- a pooled account on Testnet, whose only admin and guardian is your wallet;
- XLM and USDC, each with limits that the account itself enforces on what leaves it (100 a payout and 1,000 a day,
  unless the server says otherwise);
- a payout key that the server keeps for this business alone, and that can sign payouts within those limits, and
  nothing else.

Its page shows all of that. Then:

- **API keys.** One per service, with the scopes it needs: `read`, `write`, `withdraw`. A key is shown once: copy it
  into your secrets, then continue with the [Quickstart](../quickstart.md).
- **Webhook.** An `https://` address that the whole internet can reach. Its secret is shown once. **New secret**
  makes another, and the old one keeps signing for 24 hours, so that you can switch without missing any. See
  [Webhooks](webhooks.md).
- **Open its dashboard.** Customers, deposits, payouts, suspense and reconciliation of that business.

## Who holds what

| What                         | Where                                                                   |
| ---------------------------- | ----------------------------------------------------------------------- |
| Your wallet's key            | In your wallet. It is never sent anywhere                               |
| The payout key of a business | On the server, sealed, for that business only                           |
| API keys                     | With you. The server keeps a hash of each                               |
| The webhook secret           | With you, and on the server, sealed: it signs the webhooks that you get |

Because your wallet owns the account, you can take the server's payout key out of it at any time, without asking.
The dashboard cannot do that yet: browser wallets do not sign such operations so far. The command line can
([without Docker](../self-hosting.md#without-docker), with `STELLAR_RPC_URL` and `STELLAR_NETWORK_PASSPHRASE` of
Testnet), with your wallet's secret key in an environment variable, on a machine you trust:

```sh
muxledger account show C...                                    # the number of each payout rule
muxledger admin build remove-rule --account C... --rule 1 > stop.json
muxledger admin sign stop.json --key-env MY_WALLET_SECRET
muxledger admin submit stop.json
```

To stop everything at once, as the account's guardian: `muxledger account freeze C... --key-env MY_WALLET_SECRET`.
