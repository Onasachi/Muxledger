import {
  type ContractEvent,
  cursorScannedThrough,
  type EventPage,
  type EventSource,
  EventWindowExpiredError,
  endOfLedgerCursor,
  formatEventId,
  parseEventId,
  type TopicFilter,
} from '@muxledger/stellar';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  AccountWatch,
  type AccountWatchStore,
  type SeenDeposit,
  type WatchPosition,
} from './account-watch.js';

const USDC = 'CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4';
const OTHER_TOKEN = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const CUSTOMER = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const PAYER = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => new Address(a).toScVal();

function event(
  ledger: number,
  tx: number,
  topics: xdr.ScVal[],
  amount: bigint,
  contractId = USDC,
): ContractEvent {
  return {
    id: formatEventId({ ledger, tx, op: 0, event: 0 }),
    ledger,
    txHash: `${ledger}`.padStart(64, '0'),
    opIndex: 0,
    eventIndex: 0,
    closedAt: new Date(ledger * 5_000),
    contractId,
    topics,
    data: nativeToScVal(amount, { type: 'i128' }),
  };
}
const transfer = (ledger: number, tx: number, from: string, to: string, amount = 10n) =>
  event(ledger, tx, [sym('transfer'), addr(from), addr(to), xdr.ScVal.scvString('USDC:G')], amount);
const mint = (ledger: number, tx: number, to: string, amount = 10n) =>
  event(ledger, tx, [sym('mint'), addr(to), xdr.ScVal.scvString('USDC:G')], amount);
const burn = (ledger: number, tx: number, from: string) =>
  event(ledger, tx, [sym('burn'), addr(from), xdr.ScVal.scvString('USDC:G')], 5n);

class FakeSource implements EventSource {
  filters: TopicFilter[][] = [];
  oldest = 0;
  constructor(
    public events: ContractEvent[],
    public latest: number,
  ) {}
  async read(cursor: string, filters: TopicFilter[]): Promise<EventPage> {
    this.filters.push(filters);
    const { ledger } = parseEventId(cursor);
    if (ledger < this.oldest) throw new EventWindowExpiredError(ledger, this.oldest);
    const events = this.events.filter((e) => e.id > cursor && e.ledger <= this.latest);
    const next = endOfLedgerCursor(this.latest);
    return {
      events,
      cursor: next,
      scannedThrough: cursorScannedThrough(next),
      latestLedger: this.latest,
    };
  }
  async spentNonces(): Promise<bigint[] | null> {
    return null;
  }
}

class FakeStore implements AccountWatchStore {
  position_: WatchPosition = { cursor: '', ledger: 0 };
  contracts_: string[] = [];
  seen: SeenDeposit[] = [];
  async position() {
    return this.position_;
  }
  async contracts() {
    return this.contracts_;
  }
  async record(from: string, to: WatchPosition, deposits: SeenDeposit[]) {
    if (from !== this.position_.cursor) throw new Error('moved meanwhile');
    this.seen.push(...deposits);
    this.position_ = to;
    return deposits.length;
  }
}

const setUp = (events: ContractEvent[], latest: number) => {
  const source = new FakeSource(events, latest);
  const store = new FakeStore();
  const skipped: [number, number][] = [];
  const watch = new AccountWatch({
    source,
    store,
    latestLedger: async () => source.latest,
    onSkip: (from, to) => skipped.push([from, to]),
  });
  return { source, store, watch, skipped };
};

describe('the watch of customers’ accounts', () => {
  it('starts from now, and reads nothing while nobody has an account', async () => {
    const { source, store, watch } = setUp([transfer(5, 1, PAYER, CUSTOMER)], 10);
    expect(await watch.pollOnce()).toMatchObject({ deposits: 0, ledger: 9, caughtUp: true });
    expect(store.position_).toEqual({ cursor: endOfLedgerCursor(9), ledger: 9 });
    source.latest = 20;
    await watch.pollOnce();
    expect(store.position_.ledger).toBe(19);
    expect(source.filters).toEqual([]);
  });

  it('keeps what arrives at anybody, of the listed assets, and nothing else', async () => {
    const events = [
      transfer(11, 1, PAYER, CUSTOMER, 25n),
      mint(12, 1, CUSTOMER, 7n),
      burn(12, 2, CUSTOMER),
      // To itself, nothing arrives.
      transfer(13, 1, CUSTOMER, CUSTOMER),
      transfer(13, 2, CUSTOMER, PAYER),
      event(14, 1, [sym('transfer'), addr(PAYER), addr(CUSTOMER)], 3n, OTHER_TOKEN),
      event(15, 1, [sym('transfer'), xdr.ScVal.scvU32(1), addr(CUSTOMER)], 3n),
    ];
    const { source, store, watch } = setUp(events, 10);
    store.contracts_ = [USDC];
    await watch.pollOnce();
    source.latest = 20;
    expect(await watch.pollOnce()).toMatchObject({ deposits: 3, ledger: 20, caughtUp: true });
    expect(store.seen.map((d) => [d.ledger, d.from, d.to, d.amount])).toEqual([
      [11, PAYER, CUSTOMER, 25n],
      [12, null, CUSTOMER, 7n],
      [13, CUSTOMER, PAYER, 10n],
    ]);
    expect(store.seen[0]).toMatchObject({
      eventId: events[0]!.id,
      contract: USDC,
      txHash: events[0]!.txHash,
      closedAt: events[0]!.closedAt,
      toMuxedId: null,
    });
    // Asked only for the listed assets.
    expect(source.filters.at(-1)).toEqual([expect.objectContaining({ contractIds: [USDC] })]);
  });

  it('skips what the source no longer has, and says so', async () => {
    const { source, store, watch, skipped } = setUp([], 10);
    store.contracts_ = [USDC];
    await watch.pollOnce();
    source.latest = 50_000;
    source.oldest = 40_000;
    expect(await watch.pollOnce()).toMatchObject({ ledger: 40_100, caughtUp: false });
    expect(skipped).toEqual([[10, 40_100]]);
    expect(store.position_.ledger).toBe(40_100);
    expect(await watch.pollOnce()).toMatchObject({ ledger: 50_000, caughtUp: true });
  });

  it('does not keep anything twice when somebody else moved it meanwhile', async () => {
    const { store, watch } = setUp([transfer(11, 1, PAYER, CUSTOMER)], 20);
    store.contracts_ = [USDC];
    store.position_ = { cursor: endOfLedgerCursor(10), ledger: 10 };
    const record = store.record.bind(store);
    store.record = async (from, to, deposits) => {
      store.position_ = { cursor: endOfLedgerCursor(15), ledger: 15 };
      return record(from, to, deposits);
    };
    await expect(watch.pollOnce()).rejects.toThrow('moved meanwhile');
    expect(store.seen).toEqual([]);
  });
});
