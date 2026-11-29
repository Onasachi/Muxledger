# @muxledger/stellar

What you need to work with muxed contract addresses (`W...`, CAP-84, Protocol 30) and OpenZeppelin
smart accounts on Stellar. Apache-2.0.

Node 22.12 or later, `@stellar/stellar-sdk` 17.4.0 or later.

```ts
import { decodeMuxedContract, encodeMuxedContract, parseAddress } from '@muxledger/stellar';

const address = encodeMuxedContract('CDOROGOU...', 42n); // 'WDOROGOU...'
decodeMuxedContract(address); // { contractId, id: 42n }
parseAddress(address); // kind, base address, ID, for G, M, C and W
```

IDs are `bigint`. They are 64 bits wide and do not fit a JavaScript number.

## What is in it

|                                 |                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `address`                       | `W...` codec, strict parsing of every destination                                                  |
| `token-event`                   | Decodes `transfer`, `mint`, `burn` and `clawback` of Stellar Asset Contracts, with `to_muxed_id`   |
| `event-source`, `ledger-source` | Reads events from `getEvents`, or from whole ledgers when the window has passed, with the same IDs |
| `event-id`                      | Positions in the event stream                                                                      |
| `transaction`                   | Reads the authorization nonces out of any envelope, fee bumps included                             |
| `smart-account`                 | Rules, authorization entries and digests of OpenZeppelin smart accounts                            |
| `payment`                       | Builds a payment to a `W...` address for a wallet to sign                                          |
| `signer`                        | ed25519 in AWS KMS, Vault transit, or memory; verified before use                                  |
| `submit`                        | Direct, with fee accounts, or through OpenZeppelin Relayer (Channels)                              |
| `deploy`                        | Deploys a pooled account                                                                           |
| `rpc`                           | A small typed JSON-RPC client with retries                                                         |

## Reading deposits

```ts
import {
  balanceEventFilters,
  decodeTokenEvent,
  RpcClient,
  RpcEventSource,
} from '@muxledger/stellar';

const source = new RpcEventSource({ rpc: new RpcClient({ url }) });
const page = await source.read(cursor, balanceEventFilters(account, [token]));
for (const event of page.events) {
  const decoded = decodeTokenEvent(event.topics, event.data);
  if (decoded.ok) console.log(decoded.event.toMuxedId, decoded.event.amount);
}
```

Continue from `page.cursor`. A short page is not the last one; `page.scannedThrough` says how far it
looked. For exactly-once processing use [`@muxledger/ingestor`](../ingestor).
