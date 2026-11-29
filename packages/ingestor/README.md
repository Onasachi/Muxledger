# @muxledger/ingestor

Follows the token events of one Stellar contract account and hands them to your storage exactly once
and in order. Survives crashes, RPC outages, repeated pages, and outages longer than the RPC keeps
events. Knows nothing about ledgers or customers. Apache-2.0.

```ts
import { Ingestor, type IngestSink } from '@muxledger/ingestor';
import { LedgerMetaSource, RpcClient, RpcEventSource } from '@muxledger/stellar';

const sink: IngestSink = {
  // Asked before every poll, so tokens can be added while running.
  async target() {
    return { account: 'CDOROGOU...', tokens: ['CCW67TSZ...'], cursor: await loadCursor() };
  },
  // Store events and cursor in ONE transaction. Return false, and store nothing, if the stored
  // cursor is no longer `batch.from`. Ignore events whose ID you already have.
  async commit(batch) {
    return database.transaction(async (tx) => {
      if (!(await tx.moveCursor(batch.from, batch.to))) return false;
      for (const event of batch.events) await tx.insertIfNew(event);
      return true;
    });
  },
};

await new Ingestor({
  source: new RpcEventSource({ rpc: new RpcClient({ url: liveRpc }) }),
  backfill: new LedgerMetaSource({ rpc: new RpcClient({ url: archiveRpc }) }),
  sink,
  onError: (error, retryInMs) => console.error(error, retryInMs),
}).run(signal);
```

**`mode: 'balance'`** (default) follows everything that changes the account's balance of the given
tokens, in and out. It stops at an event it cannot decode, because skipping one could lose a
deposit.

**`mode: 'incoming'`** watches tokens of any contract, skips what it does not understand, and skips
ahead when it falls behind. For telling people that they sent the wrong thing.

For outgoing events, `spentNonces` holds the nonces that the account's authorizations spent in the
transaction, read from its effects. (Not from its envelope, which can carry any.)
Match your own payouts by those and not by transaction hash: anyone can land an authorization you
signed.
