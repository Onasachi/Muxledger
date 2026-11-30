import {
  type ContractEvent,
  cursorScannedThrough,
  type EventPage,
  type EventSource,
  EventWindowExpiredError,
  endOfLedgerCursor,
  formatEventId,
  parseEventId,
  RpcTransportError,
} from '@muxledger/stellar';
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type IngestBatch,
  Ingestor,
  type IngestSink,
  type TokenEventRecord,
  TransactionUnavailableError,
  UndecodableEventError,
} from './ingestor.js';

const POOL = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const TOKEN = 'CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4';
const OTHER = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const USER = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => new Address(a).toScVal();

function transfer(
  ledger: number,
  tx = 1,
  options: Partial<ContractEvent> & { from?: string } = {},
): ContractEvent {
  const { from = USER, ...rest } = options;
  return {
    id: formatEventId({ ledger, tx, op: 0, event: 0 }),
    ledger,
    txHash: `tx-${ledger}-${tx}`,
    opIndex: 0,
    eventIndex: 0,
    closedAt: new Date(ledger * 1_000),
    contractId: TOKEN,
    topics: [
      sym('transfer'),
      addr(from),
      addr(from === POOL ? USER : POOL),
      xdr.ScVal.scvString('X'),
    ],
    data: nativeToScVal(BigInt(ledger), { type: 'i128' }),
    ...rest,
  };
}

/** A chain that serves pages of at most `limit` events. */
class FakeSource implements EventSource {
  reads = 0;
  failures: unknown[] = [];
  oldest = 0;
  nonces: (txHash: string) => bigint[] | null = () => [7n];

  constructor(
    public events: ContractEvent[],
    public latest: number,
    readonly limit = 1_000,
  ) {}

  async read(cursor: string): Promise<EventPage> {
    this.reads += 1;
    const failure = this.failures.shift();
    if (failure) throw failure;
    const { ledger } = parseEventId(cursor);
    if (ledger < this.oldest) throw new EventWindowExpiredError(ledger, this.oldest);
    const matching = this.events.filter((e) => e.id > cursor && e.ledger <= this.latest);
    const events = matching.slice(0, this.limit);
    const next = events.length === this.limit ? events.at(-1)!.id : endOfLedgerCursor(this.latest);
    return {
      events,
      cursor: next,
      scannedThrough: cursorScannedThrough(next),
      latestLedger: this.latest,
    };
  }

  async spentNonces(txHash: string): Promise<bigint[] | null> {
    return this.nonces(txHash);
  }
}

/** A store that commits atomically, and can crash on demand. */
class FakeSink implements IngestSink {
  cursor = endOfLedgerCursor(0);
  ledger = 0;
  stored: TokenEventRecord[] = [];
  batches: IngestBatch[] = [];
  crashes = 0;
  tokens = [TOKEN];

  async target() {
    return { account: POOL, tokens: this.tokens, cursor: this.cursor };
  }

  async commit(batch: IngestBatch) {
    if (this.crashes > 0) {
      this.crashes -= 1;
      throw new Error('crash');
    }
    if (batch.from !== this.cursor) return false;
    this.batches.push(batch);
    this.stored.push(...batch.events);
    this.cursor = batch.to;
    this.ledger = batch.ledger;
    return true;
  }

  get ids() {
    return this.stored.map((e) => e.id);
  }
}

async function drain(ingestor: Ingestor, polls = 200) {
  for (let i = 0; i < polls; i++) {
    const result = await ingestor.pollOnce().catch(() => ({ caughtUp: false }));
    if (result.caughtUp) return;
  }
  throw new Error('never caught up');
}

describe('Ingestor', () => {
  it('keeps what it has, and what it has asked, when something fails on the way', async () => {
    const events = Array.from({ length: 500 }, (_, i) => transfer(5, i + 1, { from: POOL }));
    const source = new FakeSource(events, 9);
    const asked = new Map<string, number>();
    let failAt = 450;
    source.nonces = (hash) => {
      asked.set(hash, (asked.get(hash) ?? 0) + 1);
      if (asked.size === failAt) throw new RpcTransportError('getTransaction', 'timeout');
      return [7n];
    };
    const sink = new FakeSink();
    const ingestor = new Ingestor({ source, sink, batchSize: 200 });
    await expect(ingestor.pollOnce()).rejects.toThrow('timeout');
    expect(sink.stored).toHaveLength(400);
    failAt = 0;
    await drain(ingestor);
    expect(sink.ids).toEqual(events.map((e) => e.id));
    // The one that failed was asked for again, and nothing else was.
    expect([...asked.values()].filter((n) => n > 1)).toEqual([2]);
  });

  it('knows what it looked for', async () => {
    const sink = new FakeSink();
    sink.tokens = [TOKEN, OTHER];
    await new Ingestor({ source: new FakeSource([transfer(5)], 9), sink }).pollOnce();
    expect(sink.batches[0]!.tokens).toEqual([TOKEN, OTHER]);
  });

  it('stores events with their progress', async () => {
    const source = new FakeSource([transfer(5), transfer(7)], 9);
    const sink = new FakeSink();
    const result = await new Ingestor({ source, sink }).pollOnce();
    expect(result).toMatchObject({ events: 2, ledger: 9, latestLedger: 9, caughtUp: true });
    expect(sink.stored.map((e) => [e.ledger, e.amount, e.to, e.token])).toEqual([
      [5, 5n, POOL, TOKEN],
      [7, 7n, POOL, TOKEN],
    ]);
    expect(sink.ledger).toBe(9);
  });

  it('advances over empty ledgers', async () => {
    const sink = new FakeSink();
    await new Ingestor({ source: new FakeSource([], 42), sink }).pollOnce();
    expect(sink.ledger).toBe(42);
  });

  it('commits in batches that each end on a valid cursor', async () => {
    const events = [transfer(1, 1), transfer(1, 2), transfer(2), transfer(3), transfer(4)];
    const sink = new FakeSink();
    await new Ingestor({ source: new FakeSource(events, 9), sink, batchSize: 2 }).pollOnce();
    expect(sink.batches.map((b) => b.events.length)).toEqual([2, 2, 1]);
    // Ledger 3 is not complete until the next batch proves it.
    expect(sink.batches.map((b) => b.ledger)).toEqual([0, 2, 9]);
    expect(sink.batches.slice(1).map((b, i) => b.from === sink.batches[i]!.to)).toEqual([
      true,
      true,
    ]);
  });

  it('never loses or repeats an event across crashes, outages and cursor moves', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 3 })), {
          maxLength: 40,
        }),
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.constantFrom('crash', 'outage', 'none'), { maxLength: 30 }),
        async (positions, limit, batchSize, faults) => {
          const unique = new Map(positions.map(([l, t]) => [`${l}-${t}`, transfer(l, t)]));
          const events = [...unique.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
          const source = new FakeSource(events, 30, limit);
          const sink = new FakeSink();
          for (const fault of faults) {
            if (fault === 'crash') sink.crashes = 1;
            if (fault === 'outage')
              source.failures.push(new RpcTransportError('getEvents', 'down'));
            // A new process each time: no state survives but the sink's.
            await new Ingestor({ source, sink, batchSize }).pollOnce().catch(() => {});
          }
          sink.crashes = 0;
          source.failures = [];
          await drain(new Ingestor({ source, sink, batchSize }));
          expect(sink.ids).toEqual(events.map((e) => e.id));
          expect(sink.ledger).toBe(30);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('drops a page if the cursor moved while it was being read', async () => {
    const source = new FakeSource([transfer(5), transfer(7)], 9);
    const sink = new FakeSink();
    const ingestor = new Ingestor({ source, sink });
    const original = source.read.bind(source);
    source.read = async (cursor) => {
      const page = await original(cursor);
      sink.cursor = endOfLedgerCursor(4); // rewound by someone else
      return page;
    };
    expect(await ingestor.pollOnce()).toMatchObject({ events: 0, caughtUp: false });
    expect(sink.stored).toEqual([]);
    source.read = original;
    await drain(ingestor);
    expect(sink.ids).toHaveLength(2);
  });

  it('does nothing without tokens, instead of following every contract', async () => {
    const source = new FakeSource([transfer(5)], 9);
    const sink = new FakeSink();
    sink.tokens = [];
    expect((await new Ingestor({ source, sink }).pollOnce()).caughtUp).toBe(true);
    expect(source.reads).toBe(0);
  });

  it('ignores contracts that are not followed, even if the server returns them', async () => {
    const forged = transfer(5, 2, { contractId: OTHER });
    const sink = new FakeSink();
    await new Ingestor({ source: new FakeSource([transfer(5), forged], 9), sink }).pollOnce();
    expect(sink.stored.map((e) => e.token)).toEqual([TOKEN]);
  });

  it('stops at an event of a followed token it cannot decode', async () => {
    const broken = transfer(5, 1, { data: xdr.ScVal.scvVoid() });
    const sink = new FakeSink();
    const ingestor = new Ingestor({ source: new FakeSource([transfer(4), broken], 9), sink });
    await expect(ingestor.pollOnce()).rejects.toThrow(UndecodableEventError);
    expect(sink.ledger).toBe(0);
  });

  describe('outflows', () => {
    it('carry the nonces the account authorized with', async () => {
      const source = new FakeSource([transfer(5, 1, { from: POOL }), transfer(6)], 9);
      source.nonces = (hash) => (hash === 'tx-5-1' ? [11n, -12n] : null);
      const sink = new FakeSink();
      await new Ingestor({ source, sink }).pollOnce();
      expect(sink.stored.map((e) => e.spentNonces)).toEqual([[11n, -12n], null]);
    });

    it('wait until the transaction is available rather than being misjudged', async () => {
      const source = new FakeSource([transfer(5, 1, { from: POOL })], 9);
      source.nonces = () => null;
      const sink = new FakeSink();
      const ingestor = new Ingestor({ source, sink });
      await expect(ingestor.pollOnce()).rejects.toThrow(TransactionUnavailableError);
      expect(sink.stored).toEqual([]);
      source.nonces = () => [1n];
      await drain(ingestor);
      expect(sink.stored).toHaveLength(1);
    });
  });

  describe('after the event window expired', () => {
    const events = Array.from({ length: 300 }, (_, i) => transfer(i + 1));

    it('refuses to skip the gap when there is nothing to backfill from', async () => {
      const source = new FakeSource(events, 300);
      source.oldest = 200;
      const sink = new FakeSink();
      await expect(new Ingestor({ source, sink }).pollOnce()).rejects.toThrow(
        EventWindowExpiredError,
      );
      expect(sink.ledger).toBe(0);
    });

    it('backfills the gap and returns to the live source, without loss or repetition', async () => {
      const source = new FakeSource(events, 300, 37);
      source.oldest = 150;
      const archive = new FakeSource(events, 300, 11);
      const sink = new FakeSink();
      const modes: boolean[] = [];
      await drain(
        new Ingestor({
          source,
          backfill: archive,
          sink,
          onPoll: (r) => modes.push(r.backfilling),
        }),
      );
      expect(sink.ids).toEqual(events.map((e) => e.id));
      expect(modes[0]).toBe(true);
      expect(modes.at(-1)).toBe(false);
      // Asked the live source once, then not again until it can answer.
      expect(archive.reads).toBeGreaterThan(10);
      expect(source.reads).toBeLessThan(5);
    });
  });

  describe('incoming mode', () => {
    const watch = (source: FakeSource, sink: FakeSink, maxLag = 50) =>
      new Ingestor({ source, sink, mode: 'incoming', maxLag });

    it('sees every contract and skips what it cannot decode', async () => {
      const source = new FakeSource(
        [
          transfer(5, 1, { contractId: OTHER }),
          transfer(5, 2, { contractId: OTHER, data: xdr.ScVal.scvVoid() }),
        ],
        9,
      );
      const sink = new FakeSink();
      sink.tokens = [];
      await watch(source, sink).pollOnce();
      expect(sink.stored.map((e) => e.token)).toEqual([OTHER]);
    });

    it('skips ahead instead of building a backlog', async () => {
      const spam = Array.from({ length: 500 }, (_, i) => transfer(i + 1, 1, { contractId: OTHER }));
      const source = new FakeSource(spam, 500, 10);
      const sink = new FakeSink();
      await drain(watch(source, sink), 5);
      expect(sink.ledger).toBe(500);
      expect(sink.stored.length).toBeLessThan(50);
    });

    it('skips an expired window', async () => {
      const source = new FakeSource([], 500);
      source.oldest = 300;
      const sink = new FakeSink();
      await drain(watch(source, sink), 5);
      expect(sink.ledger).toBe(500);
    });
  });

  it('run() keeps going through errors, reports them, and stops when aborted', async () => {
    const source = new FakeSource([transfer(5)], 9);
    source.failures = [new RpcTransportError('getEvents', 'down'), new Error('odd')];
    const sink = new FakeSink();
    const errors: string[] = [];
    const controller = new AbortController();
    const running = new Ingestor({
      source,
      sink,
      pollMs: 1,
      onError: (e) => errors.push((e as Error).message),
      onPoll: () => controller.abort(),
    }).run(controller.signal);
    await running;
    expect(errors).toEqual(['getEvents: down', 'odd']);
    expect(sink.stored).toHaveLength(1);
  });

  it('run() does not leave the chain alone for long, however often something fails', async () => {
    const source = new FakeSource([], 9);
    source.failures = [new Error('odd')];
    const controller = new AbortController();
    const pauses: number[] = [];
    await new Ingestor({
      source,
      sink: new FakeSink(),
      pollMs: 30_000,
      onError: (_, retryInMs) => {
        pauses.push(retryInMs);
        controller.abort();
      },
    }).run(controller.signal);
    expect(pauses).toEqual([10_000]);
  });

  it('asks another source about transactions that the first has forgotten', async () => {
    const out = transfer(3, 1, { from: POOL });
    const source = new FakeSource([out], 5);
    source.nonces = () => null;
    const backfill = new FakeSource([], 5);
    backfill.nonces = () => [9n];
    const sink = new FakeSink();
    await drain(new Ingestor({ source, backfill, sink }));
    expect(sink.stored[0]!.spentNonces).toEqual([9n]);

    const alone = new Ingestor({ source, sink: new FakeSink() });
    await expect(alone.pollOnce()).rejects.toBeInstanceOf(TransactionUnavailableError);
    backfill.nonces = () => null;
    const neither = new Ingestor({ source, backfill, sink: new FakeSink() });
    await expect(neither.pollOnce()).rejects.toBeInstanceOf(TransactionUnavailableError);
  });

  it('does not hurry a source that stands still', async () => {
    const source = new FakeSource([], 5);
    // Its cursor stays where it is, although its tip is higher.
    const stuck: EventPage = {
      events: [],
      cursor: endOfLedgerCursor(3),
      scannedThrough: 3,
      latestLedger: 5,
    };
    source.read = async () => {
      source.reads += 1;
      return stuck;
    };
    const ingestor = new Ingestor({ source, sink: new FakeSink(), pollMs: 50 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 400);
    await ingestor.run(stop.signal);
    expect(source.reads).toBeGreaterThan(3);
    expect(source.reads).toBeLessThan(15);
  });
});
