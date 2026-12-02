# Guides

How to build MuxLedger into an app: what your server calls, when, and what to do with the answers. The examples use the
[TypeScript SDK](../sdk.md); everything is also plain [REST](../api.md).

| Guide                                       | For                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------- |
| [Your own business](your-own-business.md)   | Signing in with a wallet, and making a business, keys and a webhook  |
| [Customers and balances](customers.md)      | Signing customers up, finding them, showing balance and history      |
| [Deposits](deposits.md)                     | Showing the address, what wallets can pay it, money without an owner |
| [Transfers](transfers.md)                   | Customers paying each other, and fees you collect                    |
| [Payouts](payouts.md)                       | Withdrawals: how they go, how they fail, how to keep them safe       |
| [Webhooks](webhooks.md)                     | Hearing about deposits and payouts, verified                         |
| [Errors and retries](errors-and-retries.md) | Idempotency keys, what to repeat and what not                        |
| [Going live](going-live.md)                 | The checklist before real money                                      |

Everything below is from the point of view of the business's server. The customer never talks to MuxLedger: they use
your app, and your app holds the API key.

```ts
import { MuxLedger } from '@muxledger/sdk';

export const mux = new MuxLedger({
  baseUrl: process.env.MUXLEDGER_URL!, // https://...
  apiKey: process.env.MUXLEDGER_API_KEY!, // mxl_...
});
```
