/**
 * What happens if one of the parties lies: the RPC that events are read from, or whoever took
 * over a service. The ingestor, the reconciler and the payout worker are the real ones.
 */
import {
  acceptEvents,
  accountId,
  bookEvent,
  type Customer,
  checkInvariants,
  comparedThrough,
  compareEvents,
  customerBalances,
  type Database,
  type EventDifference,
  getTenant,
  latestReconciliations,
  ledgerTotalAt,
  listSuspense,
  type Movement,
  movements,
  type PoolEvent,
  rewindCursor,
  voidEvent,
} from '@muxledger/core';
import type { Ingestor } from '@muxledger/ingestor';
import type { Reconciler } from '@muxledger/reconciler';
import { endOfLedgerCursor, formatEventId } from '@muxledger/stellar';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, ingestor, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books } from '../helpers/fixtures.js';

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
});
afterEach(async () => {
  expect(await checkInvariants(db)).toEqual([]);
});
afterAll(() => drop());

const balanceOf = async (b: Books, customer: Customer) =>
  (await customerBalances(db, b.tenant.id, customer.id))[0]!.balance;

/** A pool that holds 1000 of a victim's, proven. Events and balances come from two RPCs. */
async function scene() {
  // Workers take whatever is due. What earlier scenes left is none of this one's business.
  await db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`);
  const b = await Books.create(db);
  const [victim, thief] = [await b.customer(), await b.customer()];
  const [honest, liar] = [FakeRpc.of(b), FakeRpc.of(b)];
  liar.operator = honest.operator;
  const ingest = ingestor(db, b.tenant, liar);
  const reconcile = reconciler(db, honest);
  const s = { b, victim, thief, honest, liar, ingest, reconcile };
  happens(s, b.event({ amount: 1_000n, toMuxedId: victim.muxedId }));
  await ingest.pollOnce();
  expect(await verdict(s)).toMatchObject({ status: 'ok', ledgerSeq: b.ledger });
  expect(await balanceOf(b, victim)).toBe(1_000n);
  return s;
}

type Scene = {
  b: Books;
  victim: Customer;
  thief: Customer;
  honest: FakeRpc;
  liar: FakeRpc;
  ingest: Ingestor;
  reconcile: Reconciler;
};

/** Both RPCs know of it, and have reached its ledger. */
function happens({ b, honest, liar }: Scene, ...events: PoolEvent[]) {
  for (const event of events) {
    for (const rpc of [honest, liar]) rpc.events.push(event);
    const change = event.from === b.tenant.account ? -event.amount : event.amount;
    const before = honest.balance;
    honest.balance = () => before() + change;
  }
  passes({ honest, liar }, b.ledger);
}

function passes({ honest, liar }: Pick<Scene, 'honest' | 'liar'>, ledger: number) {
  honest.ledger = ledger;
  liar.ledger = ledger;
}

/** Long enough for many ledgers to close. */
async function aDayPasses({ b }: Scene) {
  await db.query(
    `UPDATE ingest_cursor SET advanced_at = advanced_at - interval '1 day' WHERE tenant_id = $1`,
    [b.tenant.id],
  );
}

const verdict = async ({ b, reconcile }: Scene) =>
  (await reconcile.reconcileTenant(b.tenant.id))[0];

/** The thief asks for what they seem to have. Nothing may be signed, not then and not later. */
async function thiefAsks(s: Scene) {
  const { b, thief, honest, liar, ingest } = s;
  const w = await b.withdraw(thief, await balanceOf(b, thief));
  const { worker, signed } = payouts(db, liar, { proof: honest });
  await worker.processOnce();
  const first = await verdict(s);
  await worker.processOnce();
  // The chain moves on.
  b.ledger += 3;
  honest.ledger = b.ledger;
  const second = await verdict(s);
  await worker.processOnce();
  if (liar.page === null) {
    liar.ledger = b.ledger;
    await ingest.pollOnce();
    await verdict(s);
    await worker.processOnce();
  }
  expect(signed).toEqual([]);
  expect((await b.reload(w)).status).toBe('pending');
  return { w, first, second };
}

async function expectStopped({ b }: Scene, events: object[]) {
  const [last] = await latestReconciliations(db, b.tenant.id);
  expect(last).toMatchObject({ status: 'mismatch', detail: { events } });
  expect((await getTenant(db, b.tenant.id)).withdrawalsPausedAt).not.toBeNull();
  const alerts = (await b.outbox()).filter((e) => e.type === 'reconciliation.mismatch');
  expect(alerts.at(-1)?.data).toMatchObject({ events, withdrawals_paused: true });
}

describe('an RPC that serves events', () => {
  it('cannot invent one at the tip', async () => {
    const s = await scene();
    const invented = s.b.event({ amount: 800n, toMuxedId: s.thief.muxedId });
    s.liar.events.push(invented);
    passes(s, s.b.ledger);
    await s.ingest.pollOnce();
    expect(await balanceOf(s.b, s.thief)).toBe(800n);
    await thiefAsks(s);
    await expectStopped(s, [{ what: 'not_on_chain', event_id: invented.id, amount: '800' }]);
  });

  it('cannot invent one and then stand still', async () => {
    const s = await scene();
    const { b, liar, honest, ingest, thief } = s;
    // A well-formed page that ends in the middle of the next ledger, and no more after it.
    const invented = b.event({ amount: 800n, toMuxedId: thief.muxedId });
    liar.ledger = b.ledger;
    liar.page = (cursor) => ({
      events: cursor < invented.id ? [invented] : [],
      cursor: invented.id,
      latestLedger: b.ledger,
    });
    await ingest.pollOnce();
    await ingest.pollOnce();
    expect(await balanceOf(b, thief)).toBe(800n);
    const { w, second } = await thiefAsks(s);
    // Its money came in a ledger that has not been read to its end.
    expect(w.requestedLedger).toBe(invented.ledger);
    expect(second).toMatchObject({ status: 'lagging' });

    liar.page = null;
    liar.events.push(invented);
    passes({ honest, liar }, b.ledger);
    await ingest.pollOnce();
    await verdict(s);
    await expectStopped(s, [{ what: 'not_on_chain', event_id: invented.id }]);
  });

  it.each([
    ['in a ledger that was read before', -1],
    ['beyond what was read', 10],
    ['in a distant future', 2_000_000_000],
  ])('cannot invent one %s', async (_, ahead) => {
    const s = await scene();
    const { b, liar, ingest, thief } = s;
    const ledger = b.ledger + ahead;
    const invented = {
      ...b.event({ amount: 800n, toMuxedId: thief.muxedId, ledger }),
      id: formatEventId({ ledger, tx: 9, op: 0, event: 0 }),
    };
    passes(s, b.ledger);
    liar.page = () => ({
      events: [invented],
      cursor: endOfLedgerCursor(b.ledger),
      latestLedger: b.ledger,
    });
    await expect(ingest.pollOnce()).rejects.toThrow('the RPC served event');
    expect(await balanceOf(b, thief)).toBe(0n);
  });

  it('cannot have ingestion go back', async () => {
    const s = await scene();
    const { b, liar, ingest } = s;
    const before = b.ledger;
    b.ledger += 3;
    passes(s, b.ledger);
    liar.page = () => ({
      events: [],
      cursor: endOfLedgerCursor(5),
      latestLedger: b.ledger,
    });
    await expect(ingest.pollOnce()).rejects.toThrow('the RPC went back');
    const { rows } = await db.query<{ ledger_seq: string }>(
      `SELECT ledger_seq FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id],
    );
    expect(Number(rows[0]!.ledger_seq)).toBe(before);
  });

  it('cannot invent one while old ledgers are read again', async () => {
    const s = await scene();
    const { b, liar, honest, ingest, thief } = s;
    b.ledger += 15;
    passes(s, b.ledger);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok', ledgerSeq: b.ledger });
    // An operator reads the last ledgers again. There is a proof for later ones.
    const tip = b.ledger;
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, tip - 10));
    const invented = {
      ...b.event({ amount: 800n, toMuxedId: thief.muxedId, ledger: tip - 5 }),
      id: formatEventId({ ledger: tip - 5, tx: 9, op: 0, event: 0 }),
    };
    b.ledger = tip;
    liar.events.push(invented);
    liar.ledger = tip - 3;
    await ingest.pollOnce();
    expect(await balanceOf(b, thief)).toBe(800n);
    const w = await b.withdraw(thief, 800n);
    const { worker, signed } = payouts(db, liar, { proof: honest });
    await worker.processOnce();
    expect(signed).toEqual([]);
    expect(await b.backed(w)).toBe(false);
    liar.ledger = tip;
    await ingest.pollOnce();
    await verdict(s);
    await worker.processOnce();
    expect(signed).toEqual([]);
    await expectStopped(s, [{ what: 'not_on_chain', event_id: invented.id }]);
  });

  it('cannot say that a deposit was for somebody else, although the total is right', async () => {
    const s = await scene();
    const { b, victim, thief, honest, liar, ingest } = s;
    const real = b.event({ amount: 700n, toMuxedId: victim.muxedId });
    const told = { ...real, toMuxedId: thief.muxedId };
    happens(s, real);
    liar.events = liar.events.map((e) => (e.id === real.id ? told : e));
    await ingest.pollOnce();
    expect(await balanceOf(b, thief)).toBe(700n);
    expect(await ledgerTotalAt(db, b.tenant.id, b.asset.id, b.ledger)).toBe(honest.balance());
    const { w } = await thiefAsks(s);
    const sides = [
      { what: 'not_on_chain', event_id: real.id, muxed_id: thief.muxedId.toString() },
      { what: 'not_in_books', event_id: real.id, muxed_id: victim.muxedId.toString() },
    ];
    await expectStopped(s, sides);
    expect((await latestReconciliations(db, b.tenant.id))[0]!.difference).toBe(0n);
    // Another one is news, although the total is still right.
    const alerts = async () =>
      (await b.outbox()).filter((e) => e.type === 'reconciliation.mismatch').length;
    expect(await alerts()).toBe(1);
    const second = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, second);
    liar.events = liar.events.map((e) =>
      e.id === second.id ? { ...second, toMuxedId: thief.muxedId } : e,
    );
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'mismatch', difference: 0n });
    expect(await alerts()).toBe(2);
    // Who says it again does not raise the alarm again.
    await verdict(s);
    expect(await alerts()).toBe(2);

    // The way out: undo it, use another RPC, read again.
    for (const { id } of [real, second]) {
      await db.tx((tx) =>
        voidEvent(tx, b.tenant.id, {
          eventId: id,
          direction: 'in',
          reason: 'it was for somebody else',
          actor: 'cli:ops',
        }),
      );
    }
    liar.events = [...honest.events];
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, real.ledger - 1));
    passes(s, b.ledger);
    await ingest.pollOnce();
    expect(await balanceOf(b, victim)).toBe(1_705n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // What the thief asked for is not paid, but it still holds the money.
    await expect(b.resume()).rejects.toMatchObject({ code: 'books_short' });
    expect(await b.fail(w, 'cancelled')).toBe('failed');
    expect(await balanceOf(b, thief)).toBe(0n);
    expect(await b.resume()).toBe(true);
    const paid = await b.withdraw(victim, 1_700n);
    const { worker, signed } = payouts(db, liar, { proof: honest });
    await worker.processOnce();
    expect(signed).toHaveLength(1);
    expect((await b.reload(paid)).status).toBe('submitted');
  });

  it('cannot say that a payout was made, and give its money to somebody else', async () => {
    const s = await scene();
    const { b, victim, thief, honest, liar, ingest } = s;
    // The victim is paid, if it were for the RPC that the payout is sent through.
    const theirs = await b.withdraw(victim, 600n);
    const { worker, signed } = payouts(db, liar, { proof: honest });
    await worker.processOnce();
    await verdict(s);
    await worker.processOnce();
    expect(signed).toHaveLength(1);
    const payout = b.payoutEvent(await b.reload(theirs), theirs.nonce);
    const gift = b.event({ amount: 600n, toMuxedId: thief.muxedId });
    liar.events.push(payout, gift);
    passes(s, b.ledger);
    await ingest.pollOnce();
    expect((await b.reload(theirs)).status).toBe('confirmed');
    expect(await ledgerTotalAt(db, b.tenant.id, b.asset.id, b.ledger)).toBe(honest.balance());
    await thiefAsks(s);
    await expectStopped(s, [
      { what: 'not_on_chain', event_id: payout.id, direction: 'out' },
      { what: 'not_on_chain', event_id: gift.id, direction: 'in' },
    ]);
  });

  it('cannot do that to whoever only asks whether a payout can be made', async () => {
    const s = await scene();
    const { b, victim, thief, liar, ingest, reconcile } = s;
    const real = b.event({ amount: 700n, toMuxedId: victim.muxedId });
    happens(s, real);
    liar.events = liar.events.map((e) =>
      e.id === real.id ? { ...e, toMuxedId: thief.muxedId } : e,
    );
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 700n);
    // As the payout worker has it done: in a hurry, and not for the record.
    const [result] = await reconcile.reconcileTenant(b.tenant.id, new Set([b.asset.id]));
    expect(result).toMatchObject({ status: 'mismatch', difference: 0n });
    expect(await b.backed(w)).toBe(false);
    await expectStopped(s, [{ what: 'not_on_chain' }, { what: 'not_in_books' }]);
  });

  it('cannot hide what happened', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const [seen, hidden] = [
      b.event({ amount: 5n, toMuxedId: victim.muxedId }),
      b.event({ amount: 7n, toMuxedId: victim.muxedId }),
    ];
    const out = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 7n,
      spentNonces: [1n],
    });
    honest.events.push(hidden, out);
    happens(s, seen);
    passes(s, b.ledger);
    await ingest.pollOnce();
    // In and out again: nothing is missing, but something happened.
    expect(await verdict(s)).toMatchObject({ status: 'mismatch', difference: 0n });
    await expectStopped(s, [
      { what: 'not_in_books', event_id: hidden.id },
      { what: 'not_in_books', event_id: out.id },
    ]);
  });

  it('may number them differently', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const event = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, event);
    honest.events = honest.events.map((e) => (e.id === event.id ? another(e) : e));
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('cannot tell one event twice', async () => {
    const s = await scene();
    const { b, victim, liar, ingest } = s;
    const event = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, event);
    liar.events.push(another(event));
    await ingest.pollOnce();
    expect(await balanceOf(b, victim)).toBe(1_010n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch', difference: -5n });
    await expectStopped(s, [{ what: 'not_on_chain' }]);
  });
});

describe('a comparison of events', () => {
  /** One event that was booked, and how the reconciler sees it. */
  const booked = async () => {
    const s = await scene();
    const event = s.b.event({ amount: 5n, toMuxedId: s.victim.muxedId });
    happens(s, event);
    await s.ingest.pollOnce();
    const from = await comparedThrough(db, s.b.asset);
    const [seen] = movements(s.b.tenant.account, event);
    const compare = (list: Movement[], options: { from?: number; through?: number } = {}) =>
      compareEvents(db, s.b.asset, {
        from: options.from ?? from,
        through: options.through ?? s.b.ledger,
        movements: list,
      });
    return { s, from, seen: seen!, compare };
  };

  it.each<[keyof Movement, unknown]>([
    ['ledger', 1],
    ['txHash', 'ab'.repeat(32)],
    ['direction', 'out'],
    ['type', 'mint'],
    ['from', accountAddress()],
    ['from', null],
    ['to', accountAddress()],
    ['amount', 6n],
    ['muxedId', 7n],
    ['muxedId', null],
  ])('notices another %s (%s)', async (field, value) => {
    const { s, from, seen, compare } = await booked();
    const result = await compare([{ ...seen, [field]: value }]);
    expect((result as EventDifference[]).map((d) => d.what).sort()).toEqual([
      'not_in_books',
      'not_on_chain',
    ]);
    expect(await comparedThrough(db, s.b.asset)).toBe(from);
    expect(await compare([seen])).toEqual([]);
    expect(await comparedThrough(db, s.b.asset)).toBe(s.b.ledger);
  });

  it('does not care how events are numbered, but how many there are', async () => {
    const { seen, compare } = await booked();
    expect(await compare([seen, seen])).toMatchObject([{ what: 'not_in_books' }]);
    expect(await compare([])).toMatchObject([{ what: 'not_on_chain' }]);
    expect(await compare([{ ...seen, eventId: 'x' }])).toEqual([]);
  });

  it('is nothing if another one was faster, or ingestion has not got that far', async () => {
    const { s, from, seen, compare } = await booked();
    expect(await compare([seen], { through: s.b.ledger + 1 })).toBe('behind');
    expect(await compare([seen], { from: from - 1 })).toBe('moved');
    expect(await comparedThrough(db, s.b.asset)).toBe(from);
    expect(await compare([seen])).toEqual([]);
    expect(await compare([seen])).toBe('moved');
    expect(await comparedThrough(db, s.b.asset)).toBe(s.b.ledger);
  });
});

describe('the reconciler', () => {
  it('compares many events, page by page, and ledgers that a page does not end with', async () => {
    const s = await scene();
    const { b, victim, honest } = s;
    const first = b.event({ amount: 1n, toMuxedId: victim.muxedId });
    const events = [first];
    // Seven to a ledger, so that pages of a thousand end in the middle of one.
    for (let i = 1; i < 2_345; i++) {
      events.push(
        i % 7 ? another(events.at(-1)!) : b.event({ amount: 1n, toMuxedId: victim.muxedId }),
      );
    }
    happens(s, ...events);
    honest.balance = () => 1_000n + 2_345n;
    await aDayPasses(s);
    while (!(await s.ingest.pollOnce()).caughtUp);
    honest.calls.length = 0;
    expect(await verdict(s)).toMatchObject({ status: 'ok', ledgerSeq: b.ledger });
    expect(honest.calls.filter((method) => method === 'getEvents')).toHaveLength(3);
    expect(await comparedThrough(db, b.asset)).toBe(b.ledger);
    // And from there on only what is new.
    honest.calls.length = 0;
    b.ledger += 1;
    passes(s, b.ledger);
    await s.ingest.pollOnce();
    await verdict(s);
    expect(honest.calls.filter((method) => method === 'getEvents')).toHaveLength(1);
  }, 60_000);

  it('remembers how far they were the same, when they are not any more', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const last = b.event({ amount: 1n, toMuxedId: victim.muxedId });
    happens(s, last);
    await ingest.pollOnce();
    await verdict(s);
    const hidden = b.event({ amount: 1n, toMuxedId: victim.muxedId });
    honest.events.push(hidden);
    passes(s, b.ledger);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    expect(await comparedThrough(db, b.asset)).toBe(last.ledger);
  });

  it('can run twice at the same time', async () => {
    const s = await scene();
    const { b, victim, ingest, honest } = s;
    for (let i = 0; i < 20; i++) {
      happens(s, b.event({ amount: 1n, toMuxedId: victim.muxedId }));
      await ingest.pollOnce();
      const others = Array.from({ length: 4 }, () => reconciler(db, honest));
      const results = await Promise.all(
        others.map((r) => r.reconcileTenant(b.tenant.id, new Set([b.asset.id]))),
      );
      for (const [result] of results) expect(result).toMatchObject({ status: 'ok' });
      expect(await comparedThrough(db, b.asset)).toBe(b.ledger);
    }
  });

  it('does not vouch for what its RPC cannot tell any more', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const event = b.event({ amount: 50n, toMuxedId: victim.muxedId });
    happens(s, event);
    b.ledger += 500;
    passes(s, b.ledger);
    await aDayPasses(s);
    await ingest.pollOnce();
    honest.oldest = b.ledger - 100;
    const w = await b.withdraw(victim, 1_050n);
    expect(await verdict(s)).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('cannot be compared'),
    });
    expect(await b.backed(w)).toBe(false);
    expect((await getTenant(db, b.tenant.id)).withdrawalsPausedAt).toBeNull();

    // Another source has them,
    const archive = FakeRpc.of(b);
    archive.ledger = b.ledger;
    archive.events = [...honest.events];
    const helped = reconciler(db, honest, { archive });
    expect((await helped.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'ok' });
    expect(await b.backed(w)).toBe(true);
  });

  it('can be told that events are right which nobody can look up any more', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    happens(s, b.event({ amount: 50n, toMuxedId: victim.muxedId }));
    b.ledger += 500;
    passes(s, b.ledger);
    await aDayPasses(s);
    await ingest.pollOnce();
    honest.oldest = b.ledger - 100;
    expect(await verdict(s)).toMatchObject({ status: 'stale' });
    const accept = (through: number) =>
      db.tx((tx) => acceptEvents(tx, b.asset, { through, reason: 'explorer', actor: 'cli:ops' }));
    await expect(accept(b.ledger + 1)).rejects.toThrow('booked through');
    await expect(accept(1)).rejects.toThrow('compared through');
    await accept(b.ledger - 50);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const { rows } = await db.query<{ detail: object }>(
      `SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'events.accepted'`,
      [b.tenant.id],
    );
    expect(rows).toEqual([{ detail: expect.objectContaining({ reason: 'explorer' }) }]);
  });

  it('is not confused by an RPC that repeats what it said before', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const before = honest.events[0]!;
    const event = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, event);
    await ingest.pollOnce();
    honest.page = () => ({
      events: [before, event],
      cursor: endOfLedgerCursor(b.ledger),
      latestLedger: b.ledger,
    });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it.each<[string, (tip: number) => string[]]>([
    ['in circles', (tip) => [endOfLedgerCursor(tip - 2), endOfLedgerCursor(tip - 1)]],
    ['back', (tip) => [endOfLedgerCursor(tip - 3)]],
  ])('does not follow an RPC that goes %s', async (_, cursors) => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const event = b.event({ amount: 50n, toMuxedId: victim.muxedId });
    happens(s, event);
    await ingest.pollOnce();
    const list = cursors(b.ledger);
    let asked = 0;
    honest.page = () => ({
      events: [event],
      cursor: list[asked++ % list.length]!,
      latestLedger: b.ledger,
    });
    expect(await verdict(s)).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('events only through'),
    });
    expect(asked).toBeLessThan(5);
  });

  it('does not read a ledger that has no end', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    const event = b.event({ amount: 50n, toMuxedId: victim.muxedId });
    happens(s, event);
    await ingest.pollOnce();
    let next = event;
    honest.page = () => {
      const events = Array.from({ length: 10_000 }, () => {
        next = another(next);
        return next;
      });
      return { events, cursor: next.id, latestLedger: b.ledger };
    };
    expect(await verdict(s)).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('than fit into a ledger'),
    });
  }, 60_000);

  it('does not vouch for events that its RPC has not got to yet', async () => {
    const s = await scene();
    const { b, victim, honest, ingest } = s;
    happens(s, b.event({ amount: 50n, toMuxedId: victim.muxedId }));
    await ingest.pollOnce();
    // Another node behind the same address, which is a ledger behind.
    const late = endOfLedgerCursor(b.ledger - 1);
    honest.page = () => ({ events: [], cursor: late, latestLedger: b.ledger - 1 });
    expect(await verdict(s)).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('events only through'),
    });
    honest.page = null;
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('waits for whoever is booking an event, and nobody books one while it compares', async () => {
    const s = await scene();
    const { b, thief, honest } = s;
    b.ledger += 5;
    passes(s, b.ledger);
    await s.ingest.pollOnce();
    // Somebody is about to book an invented event of a ledger that is being compared.
    const invented = b.event({ amount: 800n, toMuxedId: thief.muxedId, ledger: b.ledger - 2 });
    b.ledger = honest.ledger;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let booked = () => {};
    const ready = new Promise<void>((resolve) => {
      booked = resolve;
    });
    const booking = as('ingestor').tx(async (tx) => {
      await bookEvent(tx, b.tenant, b.asset, invented);
      booked();
      await held;
    });
    await ready;
    const result = verdict(s);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await booking;
    expect(await result).toMatchObject({ status: 'mismatch' });
    await expectStopped(s, [{ what: 'not_on_chain', event_id: invented.id }]);
    // Afterwards it is too late.
    const late = b.event({ amount: 1n, toMuxedId: thief.muxedId, ledger: 1_001 });
    const book = (event: PoolEvent) =>
      as('ingestor').tx((tx) => bookEvent(tx, b.tenant, b.asset, event));
    await expect(book(late)).rejects.toThrow('was compared with the chain');
    // Also for something else under the name of one that was undone.
    await db.tx((tx) =>
      voidEvent(tx, b.tenant.id, {
        eventId: invented.id,
        direction: 'in',
        reason: 'it never happened',
        actor: 'cli:ops',
      }),
    );
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await expect(book({ ...invented, amount: 900n })).rejects.toThrow(
      'was compared with the chain',
    );
  });
});

type Queries = { query: Database['query'] };

async function insertEvent(
  tx: Queries,
  b: Books,
  e: PoolEvent,
  what: {
    status: string;
    customer?: string;
    withdrawal?: string;
    nonces?: bigint[];
    direction?: 'in' | 'out';
    resolved?: boolean;
    asset?: string;
  },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO chain_events
       (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index,
        token_c, asset_id, from_addr, to_addr, amount, to_muxed_id, closed_at, status, customer_id,
        withdrawal_id, spent_nonces, resolved_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [
      b.tenant.id,
      e.id,
      what.direction ?? (e.from === b.tenant.account ? 'out' : 'in'),
      e.type,
      e.ledger,
      e.txHash,
      e.opIndex,
      e.eventIndex,
      e.token,
      what.asset ?? b.asset.id,
      e.from,
      e.to,
      e.amount.toString(),
      e.toMuxedId?.toString() ?? null,
      e.closedAt,
      what.status,
      what.customer ?? null,
      what.withdrawal ?? null,
      what.nonces?.map(String) ?? null,
      what.resolved ? new Date() : null,
    ],
  );
  return rows[0]!.id;
}

/** Tries something as a service, and undoes it. */
async function attempt(role: RoleName, work: (tx: Queries) => Promise<unknown>): Promise<void> {
  await as(role).tx(async (tx) => {
    await work(tx);
    await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
    throw new Undone();
  });
}
class Undone extends Error {
  override readonly message = 'it went through';
}

async function accountsOf(b: Books, customer: Customer) {
  const { rows } = await db.query<{ id: string; kind: string; customer_id: string | null }>(
    'SELECT id, kind, customer_id FROM ledger_accounts WHERE tenant_id = $1',
    [b.tenant.id],
  );
  const find = (kind: string) => rows.find((r) => r.kind === kind)?.id;
  return {
    world: find('world')!,
    suspense: find('suspense')!,
    customer: rows.find((r) => r.customer_id === customer.id)!.id,
  };
}

interface Entry {
  account: string;
  amount: bigint;
}
async function insertEntries(
  tx: Queries,
  b: Books,
  reason: string,
  ref: { type?: string | null; id?: string | null; ledger?: number | null; txn?: string },
  legs: Entry[],
) {
  const { rows } = await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id');
  for (const leg of legs) {
    await tx.query(
      `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                   ref_type, ref_id, ledger_seq)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)`,
      [
        b.tenant.id,
        ref.txn ?? rows[0]!.id,
        leg.account,
        leg.amount.toString(),
        reason,
        ref.type ?? null,
        ref.id ?? null,
        ref.ledger ?? null,
      ],
    );
  }
}

describe('whoever took over the ingestor', () => {
  it('cannot move its position back, to have an old proof cover a new deposit', async () => {
    const s = await scene();
    const { b, thief, liar, honest, ingest } = s;
    liar.events.push(b.event({ amount: 800n, toMuxedId: thief.muxedId }));
    liar.ledger = b.ledger;
    await ingest.pollOnce();
    const move = (ledger: number, by = db) =>
      by.query(
        `UPDATE ingest_cursor SET ledger_seq = $2 WHERE tenant_id = $1 AND stream = 'main'`,
        [b.tenant.id, ledger],
      );
    await expect(move(1, as('ingestor'))).rejects.toThrow('reading cannot go to');
    // Where everything runs as one, it can.
    await move(1);
    const w = await b.withdraw(thief, 800n);
    await move(b.ledger);
    expect(w.requestedLedger).toBe(b.ledger);
    const { worker, signed } = payouts(db, liar, { proof: honest });
    await worker.processOnce();
    expect(signed).toEqual([]);
    honest.ledger = b.ledger;
    await verdict(s);
    await worker.processOnce();
    expect(signed).toEqual([]);
    await expectStopped(s, [{ what: 'not_on_chain' }]);
  });

  it('cannot have old payouts signed while what was proven is read again', async () => {
    const s = await scene();
    const { b, victim, liar, honest } = s;
    const w = await b.withdraw(victim, 40n);
    await verdict(s);
    expect(await b.backed(w)).toBe(true);
    const move = (ledger: number, by = db) =>
      by.query(
        `UPDATE ingest_cursor SET ledger_seq = $2 WHERE tenant_id = $1 AND stream = 'main'`,
        [b.tenant.id, ledger],
      );
    await expect(move(b.ledger - 1, as('ingestor'))).rejects.toThrow('reading cannot go to');
    await move(b.ledger - 1);
    expect(await b.backed(w)).toBe(false);
    const { worker, signed } = payouts(db, liar, { proof: honest });
    await worker.processOnce();
    expect(signed).toEqual([]);
    await move(b.ledger);
    expect(await b.backed(w)).toBe(true);
  });

  it('cannot book an event as what it is not', async () => {
    const s = await scene();
    const { b, victim, thief } = s;
    const w = await b.withdraw(victim, 40n);
    b.ledger += 1;
    passes(s, b.ledger);
    const incoming = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    const credited = { status: 'credited', customer: victim.id };
    const out = b.payoutEvent(w, w.nonce);
    const settled = {
      status: 'settled',
      customer: victim.id,
      withdrawal: w.id,
      nonces: [w.nonce],
    };
    const tries: [string, PoolEvent, Parameters<typeof insertEvent>[3]][] = [
      ['to somebody else', incoming, { ...credited, customer: thief.id }],
      ['to nobody', incoming, { status: 'credited' }],
      ['without an ID', { ...incoming, toMuxedId: null }, credited],
      ['as assigned', incoming, { ...credited, resolved: true }],
      ['as assigned from suspense', incoming, { status: 'suspense', resolved: true }],
      ['as going out', incoming, { ...credited, direction: 'out' }],
      ['as void', incoming, { ...credited, status: 'void' }],
      ['of another ledger', { ...incoming, ledger: incoming.ledger + 1 }, credited],
      ['under a name', { ...incoming, id: 'x' }, credited],
      ['of another token', { ...incoming, token: accountAddress() }, credited],
      ['as suspense of somebody', incoming, { status: 'suspense', customer: thief.id }],
      ['with another amount', { ...out, amount: 41n }, settled],
      ['at another place', { ...out, to: accountAddress() }, settled],
      ['with another nonce', out, { ...settled, nonces: [5n] }],
      ['without nonces', out, { ...settled, nonces: [] }],
      ['for somebody else', out, { ...settled, customer: thief.id }],
      ['of no payout', out, { ...settled, withdrawal: incoming.txHash.slice(0, 0) || b.tenant.id }],
      ['as coming in', out, { ...settled, direction: 'in' }],
      ['as unexpected, but a payout', out, { ...settled, status: 'unexpected' }],
    ];
    for (const [how, event, what] of tries) {
      const tried = attempt('ingestor', (tx) => insertEvent(tx, b, event, what));
      await expect(tried, how).rejects.toThrow(/cannot be|is not of|violates/);
    }
    // And what it may do, it may.
    for (const [event, what] of [
      [incoming, credited],
      [out, settled],
      [out, { status: 'unexpected', nonces: [w.nonce] }],
      [{ ...incoming, toMuxedId: null }, { status: 'suspense' }],
    ] as const) {
      const alone = attempt('ingestor', (tx) => insertEvent(tx, b, event, { ...what } as never));
      // As far as the event itself goes. But what follows from it has to follow.
      await expect(alone).rejects.toThrow(/was not entered|has not settled its payout/);
    }
  });

  it('cannot write an entry that follows from nothing', async () => {
    const s = await scene();
    const { b, victim, thief } = s;
    const w = await b.withdraw(victim, 40n, { fee: 2n });
    await b.deposit(thief, 1n);
    const { world, suspense, customer } = await accountsOf(b, victim);
    const theirs = (await accountsOf(b, thief)).customer;
    const fees = await db.tx((tx) =>
      accountId(tx, { tenantId: b.tenant.id, assetId: b.asset.id, kind: 'fees' }),
    );
    const event = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    const outgoing = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 5n,
      spentNonces: [],
    });
    const deposit = async (
      tx: Queries,
      legs: Entry[],
      ref: Partial<Parameters<typeof insertEntries>[3]> = {},
    ) => {
      const id = await insertEvent(tx, b, event, { status: 'credited', customer: victim.id });
      const reference = { type: 'chain_event', id, ledger: event.ledger, ...ref };
      await insertEntries(tx, b, 'deposit', reference, legs);
      return reference;
    };
    const good: Entry[] = [
      { account: world, amount: -5n },
      { account: customer, amount: 5n },
    ];
    const bad: [string, (tx: Queries) => Promise<unknown>][] = [
      [
        'to somebody else',
        (tx) =>
          deposit(tx, [
            { account: world, amount: -5n },
            { account: theirs, amount: 5n },
          ]),
      ],
      [
        'to suspense instead',
        (tx) =>
          deposit(tx, [
            { account: world, amount: -5n },
            { account: suspense, amount: 5n },
          ]),
      ],
      ['in two parts', (tx) => deposit(tx, [good[0]!, { account: customer, amount: 3n }])],
      ['of more', (tx) => deposit(tx, [{ account: world, amount: -6n }])],
      ['the wrong way round', (tx) => deposit(tx, [{ account: world, amount: 5n }])],
      ['at another ledger', (tx) => deposit(tx, good, { ledger: event.ledger + 1 })],
      ['for another event', (tx) => deposit(tx, good, { id: '1' })],
      ['for an event that is none', (tx) => deposit(tx, good, { id: "1'x" })],
      ['for no event', (tx) => deposit(tx, good, { type: null, id: null })],
      ['for something else', (tx) => deposit(tx, good, { type: 'asset' })],
      [
        'twice',
        async (tx) => {
          const ref = await deposit(tx, good);
          await insertEntries(tx, b, 'deposit', ref, good);
        },
      ],
      [
        'with something on top',
        async (tx) => {
          const ref = await deposit(tx, good);
          await insertEntries(tx, b, 'deposit', ref, [
            { account: theirs, amount: 5n },
            { account: customer, amount: -5n },
          ]);
        },
      ],
      [
        'of an event that moves nothing',
        async (tx) => {
          const id = await insertEvent(tx, b, event, { status: 'ignored' });
          const ref = { type: 'chain_event', id, ledger: event.ledger };
          await insertEntries(tx, b, 'deposit', ref, good);
        },
      ],
      [
        'as an outflow, from a customer',
        async (tx) => {
          const id = await insertEvent(tx, b, outgoing, { status: 'unexpected', nonces: [] });
          const ref = { type: 'chain_event', id, ledger: outgoing.ledger };
          await insertEntries(tx, b, 'outflow', ref, [
            { account: customer, amount: -5n },
            { account: world, amount: 5n },
          ]);
        },
      ],
      [
        'as a payout that was not made',
        (tx) =>
          insertEntries(tx, b, 'withdrawal', { type: 'withdrawal', id: w.id, ledger: 1_001 }, [
            { account: customer, amount: -40n },
            { account: world, amount: 40n },
          ]),
      ],
      [
        'as the fee of a payout that was not made',
        (tx) =>
          insertEntries(tx, b, 'fee', { type: 'withdrawal', id: w.id }, [
            { account: customer, amount: -2n },
            { account: fees, amount: 2n },
          ]),
      ],
      ...(['transfer', 'assignment', 'adjust'] as const).map(
        (reason): [string, (tx: Queries) => Promise<unknown>] => [
          `as ${reason}`,
          (tx) =>
            insertEntries(tx, b, reason, {}, [
              { account: customer, amount: -5n },
              { account: theirs, amount: 5n },
            ]),
        ],
      ),
      ...(['opening', 'void'] as const).map(
        (reason): [string, (tx: Queries) => Promise<unknown>] => [
          `as ${reason}`,
          (tx) =>
            insertEntries(tx, b, reason, { type: 'asset', id: b.asset.id, ledger: 1_000 }, [
              { account: world, amount: -5n },
              { account: suspense, amount: 5n },
            ]),
        ],
      ),
    ];
    for (const [how, work] of bad) {
      const tried = attempt('ingestor', work);
      await expect(tried, how).rejects.toThrow(/nothing happened that|cannot be ignored/);
    }
    await expect(attempt('ingestor', (tx) => deposit(tx, good))).rejects.toThrow('it went through');
  });

  it('cannot say what becomes of a payout that was not made', async () => {
    const s = await scene();
    const { b, victim } = s;
    const w = await b.withdraw(victim, 40n);
    const signature = await b.attempt(w);
    const set = (table: string, what: string, id: string) =>
      attempt('ingestor', (tx) => tx.query(`UPDATE ${table} SET ${what} WHERE id = $1`, [id]));
    // Giving up on a signature needs evidence, whatever it is called.
    await expect(
      set('withdrawal_attempts', `state = 'landed', closed_at = now()`, signature.id),
    ).rejects.toThrow('was not seen on the chain');
    await expect(set('withdrawal_attempts', `state = 'dead'`, signature.id)).rejects.toThrow();
    await expect(set('withdrawals', `status = 'pending'`, w.id)).rejects.toThrow('from here');
    await expect(set('withdrawals', `status = 'failed'`, w.id)).rejects.toThrow();
    await expect(
      set('withdrawals', `status = 'confirmed', settled_ledger = 1, tx_hash = 'x'`, w.id),
    ).rejects.toThrow('was not seen on the chain');
    const next = await b.withdraw(victim, 1n);
    await expect(set('withdrawals', `status = 'failed'`, next.id)).rejects.toThrow();
    for (const state of ['live', 'landed', 'dead']) {
      const insert = attempt('ingestor', (tx) =>
        tx.query(
          `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
             expiration_ledger, func_xdr, auth_xdr, state, unspent_ledger)
           VALUES (gen_random_uuid(), $1, $2, $3, 1, 1, '', '', $4, 5)`,
          [b.tenant.id, next.id, next.nonce.toString(), state],
        ),
      );
      await expect(insert, state).rejects.toThrow(/cannot start|not seen on the chain/);
    }
  });

  it('stops payouts with an outflow, and cannot start them again', async () => {
    const s = await scene();
    const { b } = s;
    const outgoing = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 5n,
      spentNonces: [],
    });
    // Without raising an alert, as whoever took it over would.
    const { world, suspense } = await accountsOf(b, s.victim);
    await as('ingestor').tx(async (tx) => {
      const id = await insertEvent(tx, b, outgoing, { status: 'unexpected', nonces: [] });
      const ref = { type: 'chain_event', id, ledger: outgoing.ledger };
      await insertEntries(tx, b, 'outflow', ref, [
        { account: suspense, amount: -5n },
        { account: world, amount: 5n },
      ]);
    });
    const paused = await getTenant(db, b.tenant.id);
    expect(paused.withdrawalsPausedReason).toContain('unexpected transfer of 5 USDC');
    // In nobody else's name.
    await as('ingestor').query('SELECT pause_withdrawals($1, $2, $3)', [
      b.tenant.id,
      'another reason',
      'cli:alice',
    ]);
    const { rows: pauses } = await db.query<{ actor: string }>(
      `SELECT actor FROM audit_log WHERE tenant_id = $1 AND action = 'withdrawals.paused'`,
      [b.tenant.id],
    );
    expect(pauses.map((p) => p.actor)).toEqual(['system', 'system']);
    for (const role of ['ingestor', 'reconciler', 'withdrawals', 'webhooks'] as const) {
      await expect(
        as(role).query('UPDATE tenants SET withdrawals_paused_at = NULL WHERE id = $1', [
          b.tenant.id,
        ]),
        role,
      ).rejects.toThrow('permission denied');
    }
  });

  it('cannot vouch for itself', async () => {
    const { b } = await scene();
    for (const sql of [
      'UPDATE event_audits SET ledger_seq = 9999999',
      'INSERT INTO event_audits (tenant_id, asset_id, ledger_seq) VALUES ($1, $1, 5)',
      'UPDATE books_proofs SET ledger_seq = 9999999',
      'INSERT INTO reconciliations DEFAULT VALUES',
    ]) {
      const params = sql.includes('$1') ? [b.tenant.id] : [];
      await expect(as('ingestor').query(sql, params), sql).rejects.toThrow('permission denied');
    }
  });

  it('cannot report what is not its business', async () => {
    const { b } = await scene();
    const report = (role: RoleName, type: string) =>
      attempt(role, (tx) =>
        tx.query(
          `INSERT INTO outbox (event_id, tenant_id, event_type, payload) VALUES ($1, $2, $3, '{}')`,
          [`evt_${type}_${role}`, b.tenant.id, type],
        ),
      );
    const may: Partial<Record<RoleName, string[]>> = {
      api: ['deposit.credited'],
      ingestor: [
        'deposit.credited',
        'deposit.suspense',
        'withdrawal.confirmed',
        'outflow.unexpected',
      ],
      withdrawals: ['withdrawal.failed', 'outflow.unexpected'],
      reconciler: ['reconciliation.mismatch'],
    };
    const all = new Set(Object.values(may).flat());
    for (const [role, types] of Object.entries(may) as [RoleName, string[]][]) {
      for (const type of all) {
        await expect(report(role, type), `${role} ${type}`).rejects.toThrow(
          types.includes(type) ? 'it went through' : 'cannot be reported from here',
        );
      }
    }
    // Nor does anybody change what was reported.
    await b.deposit(null, 5n);
    for (const role of ['api', 'webhooks', 'app'] as const) {
      await expect(
        as(role).query(`UPDATE outbox SET payload = '{}' WHERE tenant_id = $1`, [b.tenant.id]),
        role,
      ).rejects.toThrow(/permission denied|cannot be changed/);
    }
  });
});

describe('whoever took over the API', () => {
  it('cannot credit deposits, undo events, or start payouts while the books are wrong', async () => {
    const s = await scene();
    const { b, victim, thief, honest, ingest } = s;
    await b.deposit(thief, 1n);
    honest.balance = () => 1_001n;
    const { world, suspense, customer } = await accountsOf(b, victim);
    const theirs = (await accountsOf(b, thief)).customer;
    for (const reason of ['deposit', 'withdrawal', 'outflow', 'opening', 'void']) {
      const ref = { type: 'chain_event', id: '1', ledger: 1_001 };
      const tried = attempt('api', (tx) =>
        insertEntries(tx, b, reason, ref, [
          { account: world, amount: -5n },
          { account: suspense, amount: 5n },
        ]),
      );
      await expect(tried, reason).rejects.toThrow('nothing happened that');
    }
    // A transfer is made once, between those it names.
    const transfer = '01a22486-e85e-78ea-bf5f-3e22ded88d28';
    const entries = (legs: Entry[], times = 1, ref = {}) =>
      attempt('api', async (tx) => {
        await tx.query(
          `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
           VALUES ($1, $2, $3, $4, $5, 5)`,
          [transfer, b.tenant.id, b.asset.id, victim.id, thief.id],
        );
        for (let i = 0; i < times; i++) {
          const reference = { type: 'transfer', id: transfer, txn: transfer, ...ref };
          await insertEntries(tx, b, 'transfer', reference, legs);
        }
      });
    const legs = [
      { account: customer, amount: -5n },
      { account: theirs, amount: 5n },
    ];
    await expect(entries(legs)).rejects.toThrow('it went through');
    await expect(entries(legs, 2)).rejects.toThrow('nothing happened that');
    await expect(entries(legs, 2, { type: null, id: null })).rejects.toThrow(
      'nothing happened that',
    );
    await expect(entries([legs[0]!, { account: suspense, amount: 5n }])).rejects.toThrow(
      'nothing happened that',
    );
    await expect(
      entries([
        { account: theirs, amount: -5n },
        { account: customer, amount: 5n },
      ]),
    ).rejects.toThrow('nothing happened that');

    const undo = as('api').query(
      `UPDATE chain_events SET status = 'void' WHERE tenant_id = $1 AND status = 'credited'`,
      [b.tenant.id],
    );
    await expect(undo).rejects.toThrow('stays so');

    honest.balance = () => 900n;
    passes(s, b.ledger);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    const resume = (role: RoleName) =>
      as(role).query(
        `UPDATE tenants SET withdrawals_paused_at = NULL, withdrawals_paused_reason = NULL
          WHERE id = $1`,
        [b.tenant.id],
      );
    await expect(resume('api')).rejects.toThrow('the books do not match the chain');
    await resume('app');
  });

  it('cannot hand out a deposit in suspense twice, or in part', async () => {
    const s = await scene();
    const { b, victim, thief } = s;
    await b.deposit(thief, 1n);
    await b.deposit(null, 5n);
    const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, item!.id],
    );
    const event = rows[0]!.id;
    const { suspense, customer } = await accountsOf(b, victim);
    const theirs = (await accountsOf(b, thief)).customer;
    const assign = (legs: Entry[], times = 1, set = ', resolved_at = now()') =>
      attempt('api', async (tx) => {
        await tx.query(
          `UPDATE chain_events SET status = 'credited', customer_id = $2 ${set} WHERE id = $1`,
          [event, victim.id],
        );
        for (let i = 0; i < times; i++) {
          await insertEntries(tx, b, 'assignment', { type: 'chain_event', id: event }, legs);
        }
      });
    const legs = [
      { account: suspense, amount: -5n },
      { account: customer, amount: 5n },
    ];
    await expect(assign(legs)).rejects.toThrow('it went through');
    await expect(assign(legs, 2)).rejects.toThrow('nothing happened that');
    await expect(assign([legs[0]!, { account: theirs, amount: 5n }])).rejects.toThrow(
      'nothing happened that',
    );
    await expect(assign(legs, 1, '')).rejects.toThrow('stays so');
    // Nor what was credited on arrival.
    const direct = await b.deposit(victim, 5n);
    const { rows: credited } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, direct.id],
    );
    await expect(
      attempt('api', (tx) =>
        insertEntries(tx, b, 'assignment', { type: 'chain_event', id: credited[0]!.id }, legs),
      ),
    ).rejects.toThrow('nothing happened that');
    // Not before it was assigned.
    await expect(
      attempt('api', (tx) =>
        insertEntries(tx, b, 'assignment', { type: 'chain_event', id: event }, legs),
      ),
    ).rejects.toThrow('nothing happened that');
  });
});
