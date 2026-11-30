import { xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { EventWindowExpiredError, RpcBehindError } from './errors.js';
import { endOfLedgerCursor, formatEventId } from './event-id.js';
import {
  balanceEventFilters,
  incomingEventFilters,
  parseRawEvent,
  RpcEventSource,
} from './event-source.js';
import { LedgerMetaSource } from './ledger-source.js';
import { RpcClient } from './rpc.js';
import { decodeTokenEvent } from './token-event.js';

const POOL = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const TOKEN = 'CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4';

/** An RPC that answers from a script and records what it was asked. */
function scripted(...answers: object[]) {
  const asked: Record<string, unknown>[] = [];
  const rpc = new RpcClient({
    url: 'http://rpc.test',
    retry: { attempts: 1 },
    fetch: async (_url, init) => {
      asked.push(JSON.parse(String(init?.body)).params);
      return Response.json({ jsonrpc: '2.0', id: 1, ...answers.shift() });
    },
  });
  return { source: new RpcEventSource({ rpc, limit: 50 }), asked };
}

const rangeError = (oldest: number, latest: number) => ({
  error: {
    code: -32600,
    message: `startLedger must be within the ledger range: ${oldest} - ${latest}`,
  },
});
const page = (cursor: string, events: object[] = [], latestLedger = 100) => ({
  result: { events, cursor, latestLedger, oldestLedger: 1 },
});

describe('balanceEventFilters', () => {
  const ids = (n: number) => Array.from({ length: n }, () => TOKEN);

  it('covers every way a balance can change', () => {
    const [filter] = balanceEventFilters(POOL, [TOKEN]);
    const names = filter!.topics!.map((t) => xdr.ScVal.fromXdr(t[0]!, 'base64'));
    expect(names.map((n) => n.type === 'scvSymbol' && n.sym.toString())).toEqual([
      'transfer',
      'mint',
      'transfer',
      'burn',
      'clawback',
    ]);
  });

  it('respects the server limits of 5 filters, 5 contracts and 5 topics', () => {
    for (const n of [1, 5, 6, 24, 25]) {
      const filters = balanceEventFilters(POOL, ids(n));
      expect(filters.length).toBeLessThanOrEqual(5);
      expect(filters.flatMap((f) => f.contractIds)).toHaveLength(n);
      for (const f of filters) {
        expect(f.contractIds!.length).toBeLessThanOrEqual(5);
        expect(f.topics!.length).toBeLessThanOrEqual(5);
      }
    }
  });

  it('falls back to topics only for more contracts than fit', () => {
    expect(balanceEventFilters(POOL, ids(26))).toMatchObject([{ type: 'contract' }]);
    expect(balanceEventFilters(POOL, ids(26))[0]).not.toHaveProperty('contractIds');
  });

  it('refuses an empty list, which the server would read as "any contract"', () => {
    expect(() => balanceEventFilters(POOL, [])).toThrow();
    expect(incomingEventFilters(POOL)[0]).not.toHaveProperty('contractIds');
  });
});

describe('what any contract can emit', () => {
  const raw = (value: string) => ({
    id: '0025369843507564544-0000000001',
    type: 'contract',
    ledger: 5906854,
    ledgerClosedAt: '2026-11-29T12:00:00Z',
    contractId: 'CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4',
    txHash: 'ab'.repeat(32),
    topic: [xdr.ScVal.scvSymbol('transfer').toXdr('base64')],
    value,
  });

  it('is read, however deep it nests', () => {
    const encoded = Buffer.concat([
      // The SDK does not encode it either.
      ...Array.from({ length: 400 }, () => Buffer.from('000000100000000100000001', 'hex')),
      Buffer.from(xdr.ScVal.scvU32(7).toXdr()),
    ]).toString('base64');
    expect(() => xdr.ScVal.fromXdr(encoded, 'base64')).toThrow();
    let inner: xdr.ScVal = parseRawEvent(raw(encoded)).data;
    for (let i = 0; i < 400; i++) {
      if (inner.type !== 'scvVec') throw new Error('not a vector');
      inner = inner.vec![0]!;
    }
    expect(inner).toMatchObject({ type: 'scvU32', u32: 7 });
  });

  it('does not stop anyone from reading the rest', () => {
    const event = parseRawEvent(raw('AAAA'));
    expect(event).toMatchObject({ id: '0025369843507564544-0000000001', topics: [] });
    expect(decodeTokenEvent(event.topics, event.data).ok).toBe(false);
  });
});

describe('what only an RPC can say', () => {
  const raw = {
    id: '0025369843507564544-0000000001',
    type: 'contract',
    ledger: 5906854,
    ledgerClosedAt: '2026-11-29T12:00:00Z',
    contractId: 'CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4',
    txHash: 'ab'.repeat(32),
    value: xdr.ScVal.scvVoid().toXdr('base64'),
  };

  it.each(['', 'ab', 'a'.repeat(150_000), `${'ab'.repeat(32)}0`, 'AB'.repeat(32), 'zz'.repeat(32)])(
    'is no hash of a transaction if it is none (%#)',
    (txHash) => {
      expect(() => parseRawEvent({ ...raw, txHash })).toThrow('without the hash of a transaction');
    },
  );

  it.each(['', 'C', 'x'.repeat(100_000), `${raw.contractId}A`])(
    'is no contract if it is none (%#)',
    (contractId) => {
      expect(() => parseRawEvent({ ...raw, contractId })).toThrow('of no contract');
    },
  );

  it('is not read to its end if it has none', async () => {
    let sent = 0;
    let cancelled = 0;
    const client = (maxBytes: number) =>
      new RpcClient({
        url: 'http://rpc.invalid',
        maxBytes,
        retry: { attempts: 2, baseMs: 1 },
        fetch: async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                sent += 1;
                controller.enqueue(new Uint8Array(1_000_000).fill(32));
              },
              cancel() {
                cancelled += 1;
              },
            }),
          ),
      });
    // Nor is it asked for again.
    await expect(client(10_000_000).getHealth()).rejects.toThrow('longer than 10000000 bytes');
    expect(sent).toBeLessThan(15);
    expect(cancelled).toBe(1);
    // What is shorter is read, in as many parts as it comes in.
    const answer = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'gesund ä😀' } });
    const bytes = new TextEncoder().encode(answer);
    const short = new RpcClient({
      url: 'http://rpc.invalid',
      maxBytes: bytes.length,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
              controller.close();
            },
          }),
        ),
    });
    expect(await short.getHealth()).toEqual({ status: 'gesund ä😀' });
  });
});

describe('LedgerMetaSource', () => {
  it('asks for less when an answer was too large, and for more again later', async () => {
    const asked: number[] = [];
    let most = 4;
    const source = new LedgerMetaSource({
      limit: 20,
      rpc: new RpcClient({
        url: 'http://rpc.invalid',
        retry: { attempts: 1 },
        fetch: async (_, init) => {
          const { id, params } = JSON.parse(String(init?.body));
          asked.push(params.pagination.limit);
          if (params.pagination.limit > most) return new Response('too large', { status: 502 });
          const result = { ledgers: [], latestLedger: 100, oldestLedger: 1, cursor: '' };
          return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
        },
      }),
    });
    const read = () =>
      source.read(endOfLedgerCursor(10), []).then(
        () => true,
        () => false,
      );
    const results: boolean[] = [];
    for (let i = 0; i < 5; i++) results.push(await read());
    expect(results).toEqual([false, false, false, true, true]);
    expect(asked).toEqual([20, 10, 5, 2, 3]);
    most = 20;
    for (let i = 0; i < 30; i++) await read();
    expect(asked.at(-1)).toBe(20);
  });

  it('asks for less at once, if it is certain that it was too much', async () => {
    const asked: number[] = [];
    const answers = (perLedger: number) =>
      new LedgerMetaSource({
        rpc: new RpcClient({
          url: 'http://rpc.invalid',
          maxBytes: 10_000,
          retry: { attempts: 1 },
          fetch: async (_, init) => {
            const { id, params } = JSON.parse(String(init?.body));
            asked.push(params.pagination.limit);
            const rest = 'x'.repeat(params.pagination.limit * perLedger);
            const result = { ledgers: [], latestLedger: 100, oldestLedger: 1, cursor: rest };
            return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
          },
        }),
      }).read(endOfLedgerCursor(10), []);
    expect(await answers(3_000)).toMatchObject({ latestLedger: 100 });
    expect(asked.splice(0)).toEqual([20, 10, 5, 2]);
    // One has to be short enough.
    await expect(answers(11_000)).rejects.toThrow('longer than 10000 bytes');
    expect(asked).toEqual([20, 10, 5, 2, 1]);
  });
});

describe('RpcEventSource', () => {
  it('reads events although RPC 30 no longer sends inSuccessfulContractCall', async () => {
    const id = formatEventId({ ledger: 90, tx: 2, op: 0, event: 4 });
    const { source } = scripted(
      page(endOfLedgerCursor(100), [
        {
          id,
          type: 'contract',
          ledger: 90,
          ledgerClosedAt: '2026-11-27T12:20:00Z',
          contractId: TOKEN,
          txHash: 'ab'.repeat(32),
          topic: [xdr.ScVal.scvSymbol('transfer').toXdr('base64')],
          value: xdr.ScVal.scvVoid().toXdr('base64'),
        },
      ]),
    );
    const result = await source.read(endOfLedgerCursor(80), []);
    expect(result).toMatchObject({ scannedThrough: 100, latestLedger: 100 });
    expect(result.events).toMatchObject([{ id, ledger: 90, eventIndex: 4, contractId: TOKEN }]);
  });

  it('trusts the cursor, not the page size, about how far it got', async () => {
    const cut = formatEventId({ ledger: 90, tx: 2, op: 0, event: 4 });
    const { source } = scripted(page(cut));
    expect(await source.read(endOfLedgerCursor(80), [])).toMatchObject({ scannedThrough: 89 });
  });

  it('tells an expired window from a node that is behind', async () => {
    const expired = scripted(rangeError(50, 100));
    await expect(expired.source.read(endOfLedgerCursor(40), [])).rejects.toThrow(
      EventWindowExpiredError,
    );
    const behind = scripted(rangeError(50, 100));
    await expect(behind.source.read(endOfLedgerCursor(101), [])).rejects.toThrow(RpcBehindError);
  });

  it('does not mistake a cursor right before the window for a gap', async () => {
    const { source, asked } = scripted(rangeError(50, 100), page(endOfLedgerCursor(100)));
    expect(await source.read(endOfLedgerCursor(49), [])).toMatchObject({ scannedThrough: 100 });
    expect(asked[1]).toMatchObject({ startLedger: 50 });
    // One ledger earlier, ledger 49 really is missing.
    const gap = scripted(rangeError(50, 100));
    await expect(gap.source.read(endOfLedgerCursor(48), [])).rejects.toThrow(
      EventWindowExpiredError,
    );
    // A cursor inside ledger 49 may still have events of that ledger to come.
    const inside = scripted(rangeError(50, 100));
    await expect(
      inside.source.read(formatEventId({ ledger: 49, tx: 1, op: 0, event: 0 }), []),
    ).rejects.toThrow(EventWindowExpiredError);
  });
});
