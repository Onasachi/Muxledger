import { xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { EventWindowExpiredError, RpcBehindError } from './errors.js';
import { endOfLedgerCursor, formatEventId } from './event-id.js';
import { balanceEventFilters, incomingEventFilters, RpcEventSource } from './event-source.js';
import { RpcClient } from './rpc.js';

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
          txHash: 'ab',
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
