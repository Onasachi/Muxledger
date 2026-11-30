/**
 * One RPC gets something wrong, and is replaced. What operators then do, with the commands that
 * there are, has to lead back to books that are right, and nobody may be paid with money that
 * never was. (`failWithdrawal`, `voidEvent` and so on are what the commands call.)
 */
import {
  acceptEvents,
  accountId,
  adjust,
  assignSuspense,
  bookAsPayout,
  bookedElsewhere,
  type Customer,
  checkInvariants,
  comparedThrough,
  createAsset,
  type Database,
  failWithdrawal,
  getBookedEvent,
  getCursor,
  getWithdrawal,
  ledgerSink,
  listBookings,
  listLosses,
  listSuspense,
  listUnexpectedOutflows,
  MAX_APART,
  owedBy,
  type PoolEvent,
  pauseWithdrawals,
  reinstateEvent,
  resumeWithdrawals,
  rewindCursor,
  sendingStopped,
  setAssetEnabled,
  setCustomerStatus,
  shortfalls,
  transfer,
  voidEvent,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { formatEventId, RpcEventSource } from '@muxledger/stellar';
import { unprovenFor } from '@muxledger/withdrawals';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, another, contractId } from '../helpers/fixtures.js';
import {
  accountsOf,
  availableOf,
  balanceOf,
  complaints,
  follows,
  happens,
  insertEvent,
  insertLegs,
  isHonestAgain,
  look,
  passes,
  type Scene,
  saysOf,
  scene,
  verdict,
  waited,
} from '../helpers/two-rpcs.js';

let db: Database;
let owner: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, owner, as, drop } = await createDatabase(inject('databaseUrl')));
});
afterEach(async () => {
  expect(await checkInvariants(db)).toEqual([]);
});
afterAll(() => drop());

/** As `event void` does, which asks the chain. */
const undo = async (s: Scene, eventId: string, direction: 'in' | 'out' = 'in') => {
  const { id } = s.b.tenant;
  const booked = await getBookedEvent(db, id, eventId, direction);
  const elsewhere =
    booked?.withdrawalId &&
    (await bookedElsewhere(db, await getWithdrawal(db, id, booked.withdrawalId)));
  const madeIn = s.honest.events.some((e) => e.id === elsewhere) ? elsewhere : null;
  const which = { eventId, direction, reason: 'INC-40', actor: 'cli:ops', madeIn } as const;
  return db.tx((tx) => voidEvent(tx, id, which));
};
/** As `event reinstate` does: of what was undone, what the chain has. */
async function reinstate(s: Scene, real: PoolEvent, direction: 'in' | 'out' = 'in') {
  const bookings = await listBookings(db, s.b.tenant.id, real.id, direction);
  const right = bookings.find(
    (x) => x.amount === real.amount && x.toMuxedId === real.toMuxedId && x.from === real.from,
  );
  return db.tx((tx) =>
    reinstateEvent(tx, s.b.tenant.id, {
      eventId: real.id,
      direction,
      ...(right && { row: right.row }),
      reason: 'INC-40',
      actor: 'cli:ops',
    }),
  );
}
const back = (s: Scene, toLedger: number) =>
  db.tx((tx) => rewindCursor(tx, s.b.tenant.id, toLedger, s.honest.ledger));
const move = (s: Scene, from: Customer, to: Customer, amount: bigint) =>
  db.tx((tx) =>
    transfer(tx, s.b.tenant.id, { from: from.id, to: to.id, asset: s.b.asset.id, amount }),
  );
const reached = async (s: Scene) => (await getCursor(db, s.b.tenant.id, 'main')).ledgerSeq;
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: Error) => e.message,
  );
/** Asks for everything that there is, and has the real worker sign it. Returns what it signed. */
async function payOut(s: Scene, who: Customer): Promise<bigint> {
  const amount = await availableOf(s, who);
  if (amount === 0n) return 0n;
  const w = await s.b.withdraw(who, amount);
  await verdict(s);
  return (await look(as('withdrawals'), s, w.id)) > 0 ? amount : 0n;
}

describe('an event that an RPC got wrong', () => {
  it('can be said to have moved nothing, and make way for what happened', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const real = b.event({ amount: 700n, toMuxedId: victim.muxedId });
    happens(s, real);
    saysOf(liar, real, { amount: 0n });
    await ingest.pollOnce();
    expect(await complaints(s)).toEqual([`not_on_chain ${real.id}`, `not_in_books ${real.id}`]);
    isHonestAgain(s);
    await back(s, real.ledger - 1);
    expect(await refusal(ingest.pollOnce())).toContain('is not what it was when it was booked');
    expect(await undo(s, real.id)).toEqual({
      fromCustomer: 0n,
      suspense: 0n,
      unfunded: [],
      reopened: null,
      madeIn: null,
    });
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_700n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await b.resume()).toBe(true);
    // What was told then is told again, and means nothing any more.
    saysOf(liar, real, { amount: 0n });
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_700n);
  });

  it('can be a payout of nothing, which settles in the end', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const real = b.payoutEvent(await b.reload(w), w.nonce);
    happens(s, real);
    saysOf(liar, real, { amount: 0n });
    await ingest.pollOnce();
    isHonestAgain(s);
    await undo(s, real.id, 'out');
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await availableOf(s, victim)).toBe(400n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('can be undone although its customer has payouts in the queue, in any order', async () => {
    const s = await scene(db);
    const { b, thief, liar, ingest } = s;
    const real = b.event({ amount: 10n, toMuxedId: thief.muxedId });
    happens(s, real);
    saysOf(liar, real, { amount: 900n });
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 900n);
    expect(await complaints(s)).toHaveLength(2);
    isHonestAgain(s);
    passes(s, b.ledger + 2);
    // First rewinds, which the runbook does not say.
    await back(s, real.ledger - 1);
    expect(await refusal(ingest.pollOnce())).toContain('is not what it was when it was booked');
    expect(await undo(s, real.id)).toEqual({
      fromCustomer: 0n,
      suspense: -900n,
      unfunded: [w.id],
      reopened: null,
      madeIn: null,
    });
    expect(await owedBy(db, w.accountId)).toBe(900n);
    await ingest.pollOnce();
    expect(await reached(s)).toBe(b.ledger);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Of what they have now, they owe all.
    expect(await owedBy(db, w.accountId)).toBe(890n);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    await expect(b.resume()).rejects.toMatchObject({ code: 'books_short' });
    expect(await b.fail(w, 'cancelled')).toBe('failed');
    expect(await owedBy(db, w.accountId)).toBe(0n);
    // They brought 10.
    expect(await availableOf(s, thief)).toBe(10n);
    expect(await b.resume()).toBe(true);
    expect(await payOut(s, thief)).toBe(10n);
  });

  it('can be somebody’s payout that was not made, whatever ingestion waits for', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar, honest, ingest } = s;
    happens(s, b.event({ amount: 50n, toMuxedId: thief.muxedId }));
    await ingest.pollOnce();
    await verdict(s);
    const theirs = await b.withdraw(victim, 600n);
    const mine = await b.withdraw(thief, 1n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, mine.id)).toBe(1);
    const real = b.payoutEvent(await b.reload(mine), mine.nonce);
    happens(s, real);
    saysOf(liar, real, {
      to: theirs.destinationBase,
      amount: 600n,
      spentNonces: [theirs.nonce],
    });
    await ingest.pollOnce();
    expect((await b.reload(theirs)).status).toBe('confirmed');
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    await back(s, real.ledger - 1);
    expect(await refusal(ingest.pollOnce())).toContain('is not what it was when it was booked');
    // The victim's is open again, as if nobody had said that.
    expect(await undo(s, real.id, 'out')).toMatchObject({ reopened: theirs.id, suspense: 0n });
    expect((await b.reload(theirs)).status).toBe('pending');
    expect(await availableOf(s, victim)).toBe(400n);
    await waited(s, '1 day');
    await ingest.pollOnce();
    expect((await b.reload(mine)).status).toBe('confirmed');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // And it is made, because that is what they wanted.
    expect(honest.spent.has(theirs.nonce)).toBe(false);
    expect(await b.resume()).toBe(true);
    expect(await look(as('withdrawals'), s, theirs.id)).toBe(1);
    happens(s, b.payoutEvent(await b.reload(theirs), theirs.nonce));
    await ingest.pollOnce();
    expect((await b.reload(theirs)).status).toBe('confirmed');
    expect(await balanceOf(s, victim)).toBe(400n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('can have been made all the same, elsewhere', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const real = b.payoutEvent(await b.reload(w), w.nonce);
    happens(s, real);
    const { ledger } = real;
    const id = formatEventId({ ledger, tx: 999, op: 0, event: 0 });
    saysOf(liar, real, { id, txHash: 'ab'.repeat(32) });
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await complaints(s)).toEqual(
      expect.arrayContaining([`not_on_chain ${id}`, `not_in_books ${real.id}`]),
    );
    isHonestAgain(s);
    expect(await undo(s, id, 'out')).toMatchObject({ reopened: w.id, suspense: 0n });
    await back(s, ledger - 1);
    await ingest.pollOnce();
    expect(await b.reload(w)).toMatchObject({ status: 'confirmed', txHash: real.txHash });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await availableOf(s, victim)).toBe(400n);
    expect(await b.resume()).toBe(true);
  });

  it('can be two payouts that were made together meanwhile, and are found', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const [one, two] = [
      await b.withdraw(victim, 300n, { fee: 5n }),
      await b.withdraw(victim, 200n),
    ];
    await verdict(s);
    for (const w of [one, two]) expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const [lie, other] = [b.payoutEvent(one, one.nonce), b.payoutEvent(two, two.nonce)];
    liar.events.push(lie, other);
    passes(s, b.ledger);
    await ingest.pollOnce();
    // Then they land, in one transaction that spends the nonces of both, and nobody knows them.
    const spentNonces = [one.nonce, two.nonce];
    const first = b.payoutEvent(one, one.nonce, { spentNonces });
    const second = { ...another(first), to: two.destinationBase, amount: two.amount };
    const third = { ...another(second), to: accountAddress(), amount: 7n };
    happens(s, first, second, third);
    await ingest.pollOnce();
    expect(
      (await listUnexpectedOutflows(db, b.tenant.id, { limit: 9 })).map((o) => o.eventId),
    ).toEqual(expect.arrayContaining([first.id, second.id, third.id]));
    isHonestAgain(s);
    const settle = (eventId: string) =>
      db.tx((tx) => bookAsPayout(tx, b.tenant.id, { eventId, reason: 'x', actor: 'cli:ops' }));
    // Not as long as they are said to have been made elsewhere, and not what was no payout.
    for (const { id } of [first, second, third]) {
      await expect(settle(id)).rejects.toThrow('not a payout that is open');
    }
    expect(await undo(s, other.id, 'out')).toMatchObject({ reopened: two.id, madeIn: second.id });
    await expect(settle(third.id)).rejects.toThrow('not a payout that is open');
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: one.id, madeIn: first.id });
    for (const { id } of [first, second]) {
      await expect(settle(id)).rejects.toThrow('booked as settled');
    }
    await expect(settle(third.id)).rejects.toThrow('not a payout that is open');
    await expect(settle(lie.id)).rejects.toThrow('booked as void');
    for (const [w, event] of [
      [one, first],
      [two, second],
    ] as const) {
      expect(await b.reload(w)).toMatchObject({
        status: 'confirmed',
        txHash: event.txHash,
        settledLedger: event.ledger,
      });
    }
    expect(await balanceOf(s, victim)).toBe(495n);
    const told = (await b.outbox()).filter((e) => e.type === 'withdrawal.confirmed');
    expect(told.map((e) => e.data['tx_hash'])).toEqual([
      lie.txHash,
      other.txHash,
      second.txHash,
      first.txHash,
    ]);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(
      (await listUnexpectedOutflows(db, b.tenant.id, { limit: 9 })).map((o) => o.eventId),
    ).toEqual([third.id]);
  });

  it('is the same by one name only', async () => {
    const s = await scene(db);
    const { b, victim, ingest } = s;
    const real = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, real);
    await ingest.pollOnce();
    // The same transaction, the same place in it, and another number.
    const renamed = {
      ...real,
      id: formatEventId({ ledger: real.ledger, tx: 99, op: 0, event: 0 }),
    };
    await expect(b.book(renamed)).rejects.toThrow(
      `event ${renamed.id} is not what it was when it was booked, as ${real.id}`,
    );
    expect(await b.book(real)).toEqual(['duplicate']);
    expect(await balanceOf(s, victim)).toBe(1_005n);
  });

  it('is not another payout, whoever says so', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const [one, two] = [await b.withdraw(victim, 300n), await b.withdraw(victim, 200n)];
    const lie = b.payoutEvent(one, one.nonce);
    liar.events.push(lie);
    passes(s, b.ledger);
    await ingest.pollOnce();
    // Something that spent the nonce of the other one was booked before anybody knew of that.
    const real = b.payoutEvent(two, two.nonce);
    const { world, suspense } = await accountsOf(s);
    await db.tx(async (tx) => {
      const id = await insertEvent(tx, b, real, { status: 'unexpected', nonces: [two.nonce] });
      const out = { reason: 'outflow', type: 'chain_event', id, ledger: real.ledger };
      await insertLegs(tx, b, [
        { ...out, account: world, amount: 200n },
        { ...out, account: suspense, amount: -200n },
      ]);
    });
    const which = { eventId: lie.id, direction: 'out', reason: 'x', actor: 'cli:ops' } as const;
    await expect(
      db.tx((tx) => voidEvent(tx, b.tenant.id, { ...which, madeIn: real.id })),
    ).rejects.toThrow('is another payout');
    expect((await b.reload(one)).status).toBe('confirmed');
    expect((await b.reload(two)).status).toBe('pending');
    isHonestAgain(s);
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: one.id, madeIn: null });
    const settle = { eventId: real.id, reason: 'x', actor: 'cli:ops' };
    expect(await db.tx((tx) => bookAsPayout(tx, b.tenant.id, settle))).toBe(two.id);
  });

  it('can be a payout that is dated ahead, and does not wait for that either', async () => {
    const s = await scene(db);
    const { b, victim, liar, honest, ingest } = s;
    const start = b.ledger;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    // Two days of claiming more ledgers than there were.
    await waited(s, '2 days');
    const ahead = start + 200_000;
    const lie = {
      ...b.payoutEvent(w, w.nonce, { ledger: ahead }),
      id: formatEventId({ ledger: ahead, tx: 1, op: 0, event: 0 }),
    };
    liar.events.push(lie);
    liar.ledger = ahead;
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    isHonestAgain(s);
    passes(s, start + 10);
    await back(s, start);
    await ingest.pollOnce();
    expect(await complaints(s)).toEqual([`not_on_chain ${lie.id}`]);
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: w.id });
    passes(s, honest.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await b.resume()).toBe(true);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
  });

  it('can be a payout, next to a deposit that was made up, and they do not make up for each other', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar, ingest } = s;
    const friend = await b.customer();
    const theirs = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, theirs.id)).toBe(1);
    // It never left the RPC that it was sent through, which says that it landed.
    const fake = b.payoutEvent(await b.reload(theirs), theirs.nonce);
    const gift = b.event({ amount: 600n, toMuxedId: thief.muxedId });
    liar.events.push(fake, gift);
    passes(s, b.ledger);
    await ingest.pollOnce();
    await move(s, thief, friend, 600n);
    expect(await complaints(s)).toHaveLength(2);
    isHonestAgain(s);
    expect(await undo(s, gift.id)).toMatchObject({ fromCustomer: 0n, suspense: -600n });
    expect(await undo(s, fake.id, 'out')).toMatchObject({ reopened: theirs.id, suspense: 0n });
    passes(s, b.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await expect(b.resume()).rejects.toMatchObject({
      code: 'books_short',
      details: { short: [{ amount: '600' }] },
    });
    expect(await availableOf(s, victim)).toBe(400n);
    expect(await balanceOf(s, victim)).toBe(1_000n);
  });

  it('is not given back while a signature that was forgotten can still make it', async () => {
    const s = await scene(db);
    const { b, victim, liar, honest, ingest } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    // Signed just before this database was lost, and good for 600 ledgers. It was restored.
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger],
    );
    const signedElsewhere = b.ledger;
    const fake = b.payoutEvent(w, w.nonce);
    liar.events.push(fake);
    passes(s, b.ledger);
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    isHonestAgain(s);
    await undo(s, fake.id, 'out');
    passes(s, b.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Open again, so it holds its money until that is certain.
    expect(await availableOf(s, victim)).toBe(400n);
    const unmade = { unspentAt: b.ledger, signatureLedgers: 600 };
    const cancel = () =>
      db.tx((tx) => failWithdrawal(tx, w.id, { code: 'x', message: 'x' }, unmade));
    expect(await cancel()).toEqual({ until: signedElsewhere + 600 + MAX_APART });
    // It lands after all, and is what it is.
    happens(s, b.payoutEvent(await b.reload(w), w.nonce));
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await balanceOf(s, victim)).toBe(400n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(honest.spent.has(w.nonce)).toBe(true);
  });

  it('can be undone by mistake, and something false in its place as well', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const real = b.event({ amount: 70n, toMuxedId: victim.muxedId });
    happens(s, real);
    await ingest.pollOnce();
    await undo(s, real.id);
    saysOf(liar, real, { amount: 71n });
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_071n);
    expect(
      await refusal(
        db.tx((tx) =>
          reinstateEvent(tx, b.tenant.id, {
            eventId: real.id,
            direction: 'in',
            reason: 'x',
            actor: 'x',
          }),
        ),
      ),
    ).toContain('booked as credited');
    await undo(s, real.id);
    isHonestAgain(s);
    // Suppressed, because somebody said that it did not happen.
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_000n);
    await reinstate(s, real);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_070n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // What was false stays so.
    saysOf(liar, real, { amount: 71n });
    await back(s, real.ledger - 1);
    expect(await refusal(ingest.pollOnce())).toBeNull();
    expect(await balanceOf(s, victim)).toBe(1_070n);
  });

  it('can be from a time that has not come yet, and stops nothing after it was undone', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar, honest, ingest } = s;
    const start = b.ledger;
    // An hour of three ledgers a second, and then an event.
    for (let minute = 1; minute <= 60; minute++) {
      await waited(s, '60 seconds');
      liar.ledger = start + minute * 180;
      honest.ledger = start + minute * 12;
      await ingest.pollOnce();
    }
    const future = liar.ledger + 1;
    await waited(s, '60 seconds');
    const invented = {
      ...b.event({ amount: 1n, toMuxedId: thief.muxedId, ledger: future }),
      id: formatEventId({ ledger: future, tx: 1, op: 0, event: 0 }),
    };
    liar.events.push(invented);
    liar.ledger = future;
    await ingest.pollOnce();
    const then = await b.withdraw(victim, 10n);
    expect(then.requestedLedger).toBe(future);
    expect(await verdict(s)).toMatchObject({ status: 'stale' });

    isHonestAgain(s);
    passes(s, honest.ledger);
    await back(s, start);
    await ingest.pollOnce();
    // The reconciler does not wait until that ledger comes.
    expect(await complaints(s)).toEqual([`not_on_chain ${invented.id}`]);
    await undo(s, invented.id);
    passes(s, honest.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await b.resume()).toBe(true);
    const now = await b.withdraw(victim, 10n);
    expect(now.requestedLedger).toBeLessThanOrEqual(honest.ledger);
    await verdict(s);
    for (const w of [now, then]) expect(await look(as('withdrawals'), s, w.id)).toBe(1);
  });

  it('can be what an RPC says that a payout spent', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar, ingest } = s;
    happens(s, b.event({ amount: 600n, toMuxedId: thief.muxedId }));
    await ingest.pollOnce();
    await verdict(s);
    const destination = accountAddress();
    const theirs = await b.withdraw(victim, 600n, { destination });
    const mine = await b.withdraw(thief, 600n, { destination });
    await verdict(s);
    for (const w of [theirs, mine]) expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    // Only the thief's lands.
    const landed = b.payoutEvent(await b.reload(mine), mine.nonce);
    happens(s, landed);
    saysOf(liar, landed, { spentNonces: [theirs.nonce] });
    await ingest.pollOnce();
    expect((await b.reload(theirs)).status).toBe('confirmed');
    const result = await verdict(s);
    expect(result).toMatchObject({
      status: 'mismatch',
      difference: 0n,
      detail: {
        events: [
          { what: 'not_on_chain', event_id: landed.id, spent_nonces: [theirs.nonce.toString()] },
          { what: 'not_in_books', event_id: landed.id, spent_nonces: [mine.nonce.toString()] },
        ],
      },
    });
    isHonestAgain(s);
    await back(s, landed.ledger - 1);
    expect(await refusal(ingest.pollOnce())).toContain('is not what it was when it was booked');
    await undo(s, landed.id, 'out');
    await ingest.pollOnce();
    expect((await b.reload(mine)).status).toBe('confirmed');
    expect((await b.reload(theirs)).status).toBe('submitted');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('is not compared by what was not written down when it was booked', async () => {
    const s = await scene(db);
    const { b, victim, honest, ingest } = s;
    const w = await b.withdraw(victim, 40n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const real = b.payoutEvent(await b.reload(w), w.nonce);
    happens(s, real);
    await ingest.pollOnce();
    // As it was before there was a column for it.
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE chain_events DISABLE TRIGGER USER');
      await tx.query('UPDATE chain_events SET spent_nonces = NULL WHERE event_id = $1', [real.id]);
      await tx.query('ALTER TABLE chain_events ENABLE TRIGGER USER');
    });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // In whatever order an RPC says them.
    const two = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 1n,
      spentNonces: [9n, 8n],
    });
    happens(s, two);
    saysOf(honest, two, { spentNonces: [8n, 9n] });
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('can be from before the opening, where undoing it has nothing compared again', async () => {
    const s = await scene(db);
    const { b, victim, ingest } = s;
    await follows(s, 40);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const next = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    const { id } = { id: formatEventId({ ledger: 900, tx: 1, op: 0, event: 0 }) };
    const planted = { ...next, amount: 0n, ledger: 900, id };
    await as('ingestor').tx((tx) => insertEvent(tx, b, planted, { status: 'ignored' }));
    happens(s, next);
    expect(await refusal(ingest.pollOnce())).toContain(`, as ${id}`);
    const before = await comparedThrough(db, b.asset);
    await undo(s, id);
    expect(await comparedThrough(db, b.asset)).toBe(before);
    // Nor has taking that back.
    const which = { eventId: id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    expect(await comparedThrough(db, b.asset)).toBe(before);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('is not asked about again and again, as long as something differs', async () => {
    const s = await scene(db);
    const { b, honest, liar, ingest } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    for (let i = 0; i < 25; i++) {
      const out = { from: b.tenant.account, to: accountAddress(), amount: 1n };
      happens(s, b.event({ ...out, spentNonces: [BigInt(i)] }));
    }
    liar.events.push(b.event({ amount: 1n }));
    passes(s, b.ledger);
    await waited(s, '1 hour');
    await ingest.pollOnce();
    const asked = () => honest.calls.filter((c) => c === 'getTransaction').length;
    expect(await complaints(s)).toHaveLength(1);
    expect(asked()).toBe(25);
    expect(await complaints(s)).toHaveLength(1);
    expect(asked()).toBe(25);
  });

  it('is asked about again, also by the process that asked before', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const w = await b.withdraw(victim, 40n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const real = b.payoutEvent(await b.reload(w), w.nonce);
    happens(s, real);
    saysOf(liar, real, { spentNonces: [] });
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('submitted');
    isHonestAgain(s);
    await undo(s, real.id, 'out');
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    // And what it knows, it does not ask for twice, as long as nobody wants to know again.
    const asked = () => liar.calls.filter((c) => c === 'getTransaction').length;
    const before = asked();
    await ingest.pollOnce();
    expect(asked()).toBe(before);
  });

  it('can have another number, which is allowed, and is recognised as the same by nobody', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const real = b.event({ amount: 100n, toMuxedId: victim.muxedId });
    happens(s, real);
    liar.events = liar.events.map((e) => (e.id === real.id ? another(e) : e));
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    isHonestAgain(s);
    // If its ledger is read again, somebody has to say so.
    await db.query(
      `UPDATE ingest_cursor SET ledger_seq = ledger_seq - 1,
              cursor = lpad((((ledger_seq - 1) << 32) | 4294967295)::text, 19, '0') || '-4294967295'
        WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id],
    );
    expect(await refusal(ingest.pollOnce())).toContain('was compared with the chain, and has no');
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_200n);
    // Of the two, the reconciler names the one that the chain does not have by that name.
    expect(await complaints(s)).toEqual([`not_on_chain ${another(real).id}`]);
    await undo(s, another(real).id);
    expect(await balanceOf(s, victim)).toBe(1_100n);
    passes(s, b.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('is announced again when it is assigned after it was undone', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    const real = b.event({ amount: 10n });
    happens(s, real);
    saysOf(liar, real, { amount: 1_000n });
    await ingest.pollOnce();
    const assign = () =>
      as('api').tx((tx) =>
        assignSuspense(tx, b.tenant.id, {
          id: real.id,
          customerId: victim.id,
          actor: 'api_key:1',
        }),
      );
    await assign();
    await undo(s, real.id);
    isHonestAgain(s);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await listSuspense(db, b.tenant.id, { limit: 5, status: 'open' })).toHaveLength(1);
    await assign();
    const told = (await b.outbox())
      .filter((o) => o.data['event_id'] === real.id)
      .map((o) => `${o.type} ${o.data['amount']}`);
    expect(told).toEqual([
      'deposit.suspense 1000',
      'deposit.credited 1000',
      'event.voided 1000',
      'deposit.suspense 10',
      'deposit.credited 10',
    ]);
    // Each is told once: the same thing has the same ID, however often it is undone.
    const { rows } = await db.query<{ n: string; all: string }>(
      `SELECT count(DISTINCT event_id) AS n, count(*) AS all FROM outbox WHERE tenant_id = $1`,
      [b.tenant.id],
    );
    expect(rows[0]!.n).toBe(rows[0]!.all);
  });
});

describe('a deposit that was spent before it was undone', () => {
  it('is not credited twice when it is booked as what it is', async () => {
    const s = await scene(db);
    const { b, thief, liar, ingest } = s;
    const friend = await b.customer();
    const real = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    happens(s, real);
    // Only the sender is wrong.
    saysOf(liar, real, { from: accountAddress() });
    await ingest.pollOnce();
    await move(s, thief, friend, 100n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch', difference: 0n });
    isHonestAgain(s);
    expect(await undo(s, real.id)).toEqual({
      fromCustomer: 0n,
      suspense: -100n,
      unfunded: [],
      reopened: null,
      madeIn: null,
    });
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect([await balanceOf(s, thief), await balanceOf(s, friend)]).toEqual([0n, 100n]);
    expect(await b.resume()).toBe(true);
    expect((await payOut(s, friend)) + (await payOut(s, thief))).toBe(100n);
  });

  it('is not credited twice when it is reinstated', async () => {
    const s = await scene(db);
    const { b, thief, ingest, honest } = s;
    const friend = await b.customer();
    const real = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    happens(s, real);
    await ingest.pollOnce();
    await move(s, thief, friend, 60n);
    // RECONCILE_RPC_URL had lost it, and the operator believed it.
    const all = [...honest.events];
    honest.events = honest.events.filter((e) => e.id !== real.id);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    expect(await undo(s, real.id)).toEqual({
      fromCustomer: 40n,
      suspense: -60n,
      unfunded: [],
      reopened: null,
      madeIn: null,
    });
    honest.events = all;
    await reinstate(s, real);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect([await balanceOf(s, thief), await balanceOf(s, friend)]).toEqual([40n, 60n]);
    expect(await b.resume()).toBe(true);
    expect((await payOut(s, friend)) + (await payOut(s, thief))).toBe(100n);
  });

  it('has its payouts made after all, when it is reinstated', async () => {
    const s = await scene(db);
    const { b, thief, ingest, honest } = s;
    const real = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    happens(s, real);
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 100n);
    const all = [...honest.events];
    honest.events = honest.events.filter((e) => e.id !== real.id);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    expect(await undo(s, real.id)).toEqual({
      fromCustomer: 0n,
      suspense: -100n,
      unfunded: [w.id],
      reopened: null,
      madeIn: null,
    });
    honest.events = all;
    await reinstate(s, real);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await owedBy(db, w.accountId)).toBe(0n);
    expect(await b.resume()).toBe(true);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    expect(await availableOf(s, thief)).toBe(0n);
  });

  it('is paid back once, if its payout is cancelled before it is reinstated', async () => {
    const s = await scene(db);
    const { b, thief, ingest, honest } = s;
    const real = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    happens(s, real);
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 100n);
    const all = [...honest.events];
    honest.events = honest.events.filter((e) => e.id !== real.id);
    await undo(s, real.id);
    expect(await b.fail(w)).toBe('failed');
    expect(await owedBy(db, w.accountId)).toBe(0n);
    honest.events = all;
    await reinstate(s, real);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await availableOf(s, thief)).toBe(100n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('is paid back, and not what is owed for others', async () => {
    const s = await scene(db);
    const { b, thief, liar, honest, ingest } = s;
    const friend = await b.customer();
    const first = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    const second = b.event({ amount: 50n, toMuxedId: thief.muxedId });
    happens(s, first);
    liar.events.push(second);
    await ingest.pollOnce();
    await move(s, thief, friend, 150n);
    // Only one of them is false. The other one is undone as well.
    for (const { id } of [first, second]) await undo(s, id);
    const { of } = await accountsOf(s);
    const account = of(thief);
    expect([await owedBy(db, account), await owedBy(db, of(friend))]).toEqual([150n, 0n]);
    const losses = await listLosses(db, b.tenant.id);
    expect(losses.reduce((sum, l) => sum + l.short, 0n)).toBe(150n);
    for (const loss of losses) {
      expect(loss).toEqual({
        eventId: expect.any(String),
        what: 'deposit undone',
        asset: 'USDC',
        contract: b.asset.contract,
        customerId: thief.id,
        externalRef: thief.externalRef,
        short: expect.any(BigInt),
        owed: loss.short,
        payouts: [],
      });
    }
    isHonestAgain(s);
    await reinstate(s, first);
    await back(s, first.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, thief)).toBe(0n);
    expect(await owedBy(db, account)).toBe(50n);
    expect(honest.events).toContain(first);
    // Nor in another asset.
    const other = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: b.ledger,
      }),
    );
    const theirs = await db.tx((tx) =>
      accountId(tx, {
        tenantId: b.tenant.id,
        assetId: other.id,
        kind: 'customer',
        customerId: thief.id,
      }),
    );
    expect(await owedBy(db, theirs)).toBe(0n);
  });

  it('is paid back with others, when the payout that they were for is cancelled', async () => {
    const s = await scene(db);
    const { b, thief, liar, ingest } = s;
    const lies = [60n, 40n].map((amount) => b.event({ amount, toMuxedId: thief.muxedId }));
    liar.events.push(...lies);
    happens(s, b.event({ amount: 7n, toMuxedId: thief.muxedId }));
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 100n, { fee: 5n });
    isHonestAgain(s);
    for (const { id } of lies) await undo(s, id);
    expect(await owedBy(db, w.accountId)).toBe(98n);
    expect(await b.fail(w)).toBe('failed');
    expect(await owedBy(db, w.accountId)).toBe(0n);
    expect(await availableOf(s, thief)).toBe(7n);
    passes(s, b.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await b.resume()).toBe(true);
    await expect(b.withdraw(thief, 8n)).rejects.toMatchObject({ code: 'insufficient_funds' });
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
  });

  it.each(['before', 'after'])(
    'is what a payout would have been made with, if that is undone %s it',
    async (when) => {
      const s = await scene(db);
      const { b, victim, thief, liar, ingest } = s;
      happens(s, b.event({ amount: 10n, toMuxedId: thief.muxedId }));
      const gift = b.event({ amount: 900n, toMuxedId: thief.muxedId });
      liar.events.push(gift);
      passes(s, b.ledger);
      await ingest.pollOnce();
      const w = await b.withdraw(thief, 890n, { fee: 5n });
      const paid = b.payoutEvent(w, w.nonce);
      liar.events.push(paid);
      passes(s, b.ledger);
      await ingest.pollOnce();
      expect((await b.reload(w)).status).toBe('confirmed');
      isHonestAgain(s);
      const payout = () => undo(s, paid.id, 'out');
      if (when === 'before') {
        expect(await payout()).toMatchObject({ reopened: w.id, unfunded: [] });
        expect(await undo(s, gift.id)).toMatchObject({ fromCustomer: 15n, unfunded: [w.id] });
      } else {
        expect(await undo(s, gift.id)).toMatchObject({ fromCustomer: 15n, unfunded: [] });
        expect(await payout()).toMatchObject({ reopened: w.id, unfunded: [w.id] });
      }
      await back(s, 1_000);
      await ingest.pollOnce();
      passes(s, b.ledger + 1);
      await ingest.pollOnce();
      expect(await verdict(s)).toMatchObject({ status: 'ok' });
      expect(await b.resume({ despiteShortfall: true })).toBe(true);
      expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
      expect(await look(as('withdrawals'), s, w.id)).toBe(0);
      expect(await b.fail(w)).toBe('failed');
      expect([await balanceOf(s, thief), await balanceOf(s, victim)]).toEqual([10n, 1_000n]);
      expect(await shortfalls(db, b.tenant.id)).toEqual([]);
      expect(await listLosses(db, b.tenant.id)).toEqual([]);
    },
  );

  it('is paid back by whoever is charged for it, and not a second time', async () => {
    const s = await scene(db);
    const { b, thief, liar, ingest } = s;
    const lie = b.event({ amount: 900n, toMuxedId: thief.muxedId });
    liar.events.push(lie);
    passes(s, b.ledger);
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 900n);
    isHonestAgain(s);
    expect(await undo(s, lie.id)).toMatchObject({ suspense: -900n, unfunded: [w.id] });
    // They bring it, and more.
    happens(s, b.event({ amount: 1_000n, toMuxedId: thief.muxedId }));
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const charge = (amount: bigint, key: string, about?: string) =>
      db.tx((tx) =>
        adjust(tx, b.tenant.id, {
          asset: 'USDC',
          from: thief.id,
          to: 'suspense',
          amount,
          reason: 'INC-40',
          actor: 'cli:ops',
          key,
          ...(about && { for: about }),
        }),
      );
    expect(await charge(500n, 'a', lie.id)).toMatchObject({ repeated: false, repaid: 500n });
    expect(await owedBy(db, w.accountId)).toBe(400n);
    // Asked for again, it is not done again, whatever it was.
    expect(await charge(500n, 'a', lie.id)).toMatchObject({ repeated: true, repaid: 500n });
    await expect(charge(501n, 'a', lie.id)).rejects.toThrow('used for something else');
    await expect(charge(450n, 'b', lie.id)).rejects.toThrow('no more than 400');
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect(await charge(400n, 'b', lie.id)).toMatchObject({ repeated: false, repaid: 400n });
    expect(await charge(400n, 'b', lie.id)).toMatchObject({ repeated: true, repaid: 400n });
    expect(await owedBy(db, w.accountId)).toBe(0n);
    expect(await balanceOf(s, thief)).toBe(1_000n);
    // So their payout is made.
    expect(await b.resume()).toBe(true);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    expect(await charge(10n, 'c')).toMatchObject({ repeated: false, repaid: 0n });
  });

  it('is not credited twice by assigning it', async () => {
    const s = await scene(db);
    const { b, thief, ingest } = s;
    const friend = await b.customer();
    const stray = b.event({ amount: 100n });
    const theirs = b.event({ amount: 70n, toMuxedId: thief.muxedId });
    happens(s, stray, theirs);
    await ingest.pollOnce();
    const assign = (id: string) =>
      as('api').tx((tx) =>
        assignSuspense(tx, b.tenant.id, { id, customerId: thief.id, actor: 'api_key:1' }),
      );
    await assign(stray.id);
    await move(s, thief, friend, 170n);
    for (const event of [stray, theirs]) {
      await undo(s, event.id);
      await reinstate(s, event);
    }
    // While it is looked into, support disables the customer. Then both are in suspense.
    const status = (to: 'active' | 'disabled') =>
      as('api').tx((tx) => setCustomerStatus(tx, b.tenant.id, thief.id, to, 'api_key:1'));
    await status('disabled');
    await back(s, stray.ledger - 1);
    await ingest.pollOnce();
    await status('active');
    expect(await listSuspense(db, b.tenant.id, { limit: 5, status: 'open' })).toHaveLength(2);
    expect(await listLosses(db, b.tenant.id)).toMatchObject([{ short: 100n }, { short: 70n }]);
    await assign(stray.id);
    await assign(theirs.id);
    expect([await balanceOf(s, thief), await balanceOf(s, friend)]).toEqual([0n, 170n]);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await b.resume()).toBe(true);
    expect(await payOut(s, friend)).toBe(170n);
  });

  it('stops payouts when it is undone, also if nothing else does', async () => {
    const s = await scene(db);
    const { b, thief, liar, ingest } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const friend = await b.customer();
    const lie = b.event({ amount: 800n, toMuxedId: thief.muxedId });
    const kept = b.event({ amount: 9n, toMuxedId: thief.muxedId });
    liar.events.push(lie, kept);
    passes(s, b.ledger);
    await ingest.pollOnce();
    // Of what they still have, nothing is missing.
    await undo(s, kept.id);
    expect((await b.tenantNow()).withdrawalsPausedAt).toBeNull();
    await move(s, thief, friend, 800n);
    const w = await b.withdraw(friend, 800n);
    isHonestAgain(s);
    await undo(s, lie.id);
    expect((await b.tenantNow()).withdrawalsPausedReason).toBe(
      `event ${lie.id} was undone, and 800 of it had been spent`,
    );
    await ingest.pollOnce();
    passes(s, b.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    await expect(b.resume()).rejects.toMatchObject({ code: 'books_short' });
  });

  it('has its payouts fail like others, when it is reinstated and they cannot be made', async () => {
    const s = await scene(db);
    const { b, thief, ingest, honest, liar } = s;
    const real = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    happens(s, real);
    await ingest.pollOnce();
    const w = await b.withdraw(thief, 100n);
    await undo(s, real.id);
    await reinstate(s, real);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await b.resume()).toBe(true);
    liar.transferError = 'HostError: Error(Contract, #13)';
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect((await b.reload(w)).status).toBe('failed');
    expect(await availableOf(s, thief)).toBe(100n);
    expect(honest.spent.size).toBe(0);
  });

  it('does not make its customer pay for somebody else whom it was for', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar, ingest } = s;
    const friend = await b.customer();
    const real = b.event({ amount: 100n, toMuxedId: victim.muxedId });
    happens(s, real);
    saysOf(liar, real, { toMuxedId: thief.muxedId });
    await ingest.pollOnce();
    await move(s, thief, friend, 100n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch', difference: 0n });
    isHonestAgain(s);
    await undo(s, real.id);
    await back(s, real.ledger - 1);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_100n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Somebody has to decide who bears it, before anybody is paid.
    await expect(b.resume()).rejects.toMatchObject({
      code: 'books_short',
      details: { short: [{ asset: 'USDC', amount: '100' }] },
    });
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: friend.id,
        to: 'suspense',
        amount: 100n,
        reason: 'INC-40',
        actor: 'cli:ops',
        for: real.id,
      }),
    );
    expect(await b.resume()).toBe(true);
  });

  it('is not paid out by whoever it was passed on to, unless somebody insists', async () => {
    const s = await scene(db);
    const { b, thief, liar, ingest } = s;
    const friend = await b.customer();
    const invented = b.event({ amount: 800n, toMuxedId: thief.muxedId });
    liar.events.push(invented);
    passes(s, b.ledger);
    await ingest.pollOnce();
    await move(s, thief, friend, 800n);
    const w = await b.withdraw(friend, 800n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    await undo(s, invented.id);
    passes(s, b.ledger + 1);
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await expect(b.resume()).rejects.toMatchObject({ code: 'books_short' });
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect(await b.fail(w)).toBe('failed');
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: friend.id,
        to: 'suspense',
        amount: 800n,
        reason: 'INC-40',
        actor: 'cli:ops',
        for: invented.id,
      }),
    );
    expect(await b.resume()).toBe(true);
  });
});

describe('the breaker', () => {
  const theft = ({ b }: Scene, amount: bigint) =>
    b.event({ from: b.tenant.account, to: accountAddress(), amount, spentNonces: [] });
  const resume = ({ b }: Scene, seen: Date) =>
    as('api').tx((tx) => resumeWithdrawals(tx, b.tenant.id, 'api_key:1', seen));

  it('is not reset over something that nobody has seen', async () => {
    const s = await scene(db);
    const { b, ingest } = s;
    /** Somebody says who bears it. */
    const borne = (amount: bigint, { id }: PoolEvent) =>
      db.tx((tx) =>
        adjust(tx, b.tenant.id, {
          asset: 'USDC',
          from: s.victim.id,
          to: 'suspense',
          amount,
          reason: 'x',
          actor: 'x',
          for: id,
        }),
      );
    const first = theft(s, 1n);
    happens(s, first);
    await ingest.pollOnce();
    await borne(1n, first);
    const shown = (await b.tenantNow()).withdrawalsPausedAt!;
    // Meanwhile the operator key is stolen.
    const second = theft(s, 500n);
    happens(s, second);
    await ingest.pollOnce();
    await verdict(s);
    await borne(500n, second);
    await expect(resume(s, shown)).rejects.toMatchObject({ code: 'withdrawals_paused' });
    const now = (await b.tenantNow()).withdrawalsPausedAt!;
    expect(await resume(s, now)).toBe(true);
  });

  it('compares whole reasons, and shows the last ones', async () => {
    const s = await scene(db);
    const { b } = s;
    const pause = (reason: string, actor = 'system') =>
      db.tx((tx) => pauseWithdrawals(tx, b.tenant.id, reason, actor));
    const reason = async () => (await b.tenantNow()).withdrawalsPausedReason!;
    expect(await pause('drill: restore on staging')).toBe(true);
    expect(await pause('restore')).toBe(true);
    expect(await reason()).toBe('drill: restore on staging; restore');
    expect(await pause('restore')).toBe(false);
    // What looks like two reasons is one.
    expect(await pause('drill; restore')).toBe(true);
    expect(await pause('drill; restore')).toBe(false);
    for (let i = 0; i < 12; i++) expect(await pause(`${'x'.repeat(100)} ${i}`)).toBe(true);
    expect(await reason()).toHaveLength(1_000);
    expect(await reason()).toMatch(/ 11$/);
    // A human who says the same is somebody else.
    const before = await b.tenantNow();
    expect(await pause(`${'x'.repeat(100)} 11`, 'cli:ops')).toBe(true);
    expect(await reason()).toBe(before.withdrawalsPausedReason);
    await expect(resume(s, before.withdrawalsPausedAt!)).rejects.toMatchObject({
      code: 'withdrawals_paused',
    });
  });

  it('keeps a pause of somebody else', async () => {
    const s = await scene(db);
    const { b } = s;
    const pause = (reason: string, actor: string, role: RoleName) =>
      as(role).tx((tx) => pauseWithdrawals(tx, b.tenant.id, reason, actor));
    await pause('maintenance of the shop', 'api_key:1', 'api');
    const shown = (await b.tenantNow()).withdrawalsPausedAt!;
    expect(await pause('restore', 'cli:ops', 'app')).toBe(true);
    await expect(resume(s, shown)).rejects.toMatchObject({
      details: { reason: 'maintenance of the shop; restore' },
    });
    expect((await b.tenantNow()).withdrawalsPausedAt).not.toBeNull();
  });
});

describe('an archive', () => {
  it('that served events does not confirm them', async () => {
    const s = await scene(db);
    const { b, victim, thief, honest, liar: live } = s;
    // Both RPCs are honest, and keep the last 100 ledgers. The archive is not.
    const real = b.event({ amount: 700n, toMuxedId: victim.muxedId });
    happens(s, real);
    const archive = FakeRpc.of(b);
    archive.events = honest.events.map((e) =>
      e.id === real.id ? { ...e, toMuxedId: thief.muxedId } : e,
    );
    passes(s, b.ledger + 500);
    archive.ledger = b.ledger;
    honest.oldest = b.ledger - 100;
    live.oldest = b.ledger - 100;
    await waited(s, '1 day');
    const source = (rpc: FakeRpc) => new RpcEventSource({ rpc: rpc.client });
    const reading = new Ingestor({
      source: source(live),
      backfill: source(archive),
      sink: ledgerSink(as('ingestor'), b.tenant.id),
    });
    for (let i = 0; i < 5; i++) await reading.pollOnce();
    expect(await reached(s)).toBe(b.ledger);
    expect(await balanceOf(s, thief)).toBe(700n);
    // The reconciler has none, or another one.
    const w = await b.withdraw(thief, 700n);
    const alone = await reconciler(as('reconciler'), honest).reconcileTenant(b.tenant.id);
    expect(alone[0]).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('cannot be compared'),
    });
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    const other = FakeRpc.of(b);
    other.events = [...honest.events];
    other.ledger = b.ledger;
    const second = reconciler(as('reconciler'), honest, { archive: other });
    expect((await second.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'mismatch' });
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    // Or somebody has looked, and says so.
    await db.tx((tx) =>
      acceptEvents(tx, b.asset, { through: b.ledger - 100, reason: 'x', actor: 'cli:ops' }),
    );
  });

  it('is asked what a payout spent, if the RPC does not have the transaction any more', async () => {
    const s = await scene(db);
    const { b, victim, honest, ingest } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const paid = b.payoutEvent(await b.reload(w), w.nonce);
    happens(s, paid);
    await ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    honest.forgotten.add(paid.txHash);
    expect(await verdict(s)).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining(`does not have transaction ${paid.txHash}`),
    });
    const archive = FakeRpc.of(b);
    archive.events = [...honest.events];
    archive.ledger = b.ledger;
    const second = reconciler(as('reconciler'), honest, { archive });
    expect((await second.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'ok' });
  });
});

it('an issuer that mints and claws back the largest amounts does not stop anybody else', async () => {
  const s = await scene(db);
  const { b, thief, ingest } = s;
  const max = (1n << 127n) - 1n;
  for (let round = 0; round < 14; round++) {
    const mint = { type: 'mint', from: null, toMuxedId: thief.muxedId } as const;
    const clawback = { type: 'clawback', from: b.tenant.account, to: null } as const;
    for (const what of [mint, clawback]) {
      happens(s, b.event({ ...what, amount: max - 1_000n, spentNonces: [] }));
      await waited(s, '1 hour');
      await ingest.pollOnce();
    }
  }
  expect(await balanceOf(s, thief)).toBe(14n * (max - 1_000n));
  expect(await verdict(s)).toMatchObject({ status: 'ok' });
  // A lie of that size is noticed, and not too large to be written down.
  for (let i = 0; i < 8; i++) s.liar.events.push(b.event({ amount: max }));
  s.liar.ledger = b.ledger;
  s.honest.ledger = b.ledger;
  await waited(s, '1 hour');
  await ingest.pollOnce();
  expect(await verdict(s)).toMatchObject({ status: 'mismatch', difference: -8n * max });
  for (const { id } of s.liar.events.slice(-8)) await undo(s, id);
  isHonestAgain(s);
  await db.tx((tx) => setAssetEnabled(tx, b.tenant.id, b.asset.id, false));
});

describe('payouts', () => {
  it('that must fail do not hold up the others, however far ingestion is behind', async () => {
    const s = await scene(db);
    const { b, victim, honest, liar } = s;
    const refused = await Promise.all([1, 2, 3, 4].map(() => b.withdraw(victim, 1n)));
    await verdict(s);
    liar.transferError = 'HostError: Error(Contract, #13)';
    // (For as long as anything is signed, or given up on.)
    honest.ledger = b.ledger + 20;
    const started = Date.now();
    await db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = ANY($1)', [
      refused.map((w) => w.id),
    ]);
    const { worker } = payouts(as('withdrawals'), liar, { proof: honest, concurrency: 1 });
    for (let i = 0; i < 4; i++) await worker.processOnce();
    expect(Date.now() - started).toBeLessThan(5_000);
    for (const w of refused) expect((await b.reload(w)).status).toBe('failed');
  });

  it('do not live for as long as one RPC says that the chain is ahead', async () => {
    const s = await scene(db);
    const { b, victim, honest, liar } = s;
    const w = await b.withdraw(victim, 1n);
    await verdict(s);
    await waited(s, '1 hour');
    liar.ledger = b.ledger + 2_000;
    await s.ingest.pollOnce();
    // (Proven at that ledger, whoever does that.)
    await b.db.query('UPDATE event_audits SET ledger_seq = $2 WHERE asset_id = $1', [
      b.asset.id,
      liar.ledger,
    ]);
    b.ledger = liar.ledger;
    await b.reconcile();
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const { rows } = await db.query<{ expiration_ledger: string }>(
      'SELECT expiration_ledger FROM withdrawal_attempts WHERE withdrawal_id = $1',
      [w.id],
    );
    expect(Number(rows[0]!.expiration_ledger)).toBe(honest.ledger + 60 + 60);
  });

  it('that wait for a proof ask for it less often as time passes', () => {
    const after = (seconds: number) =>
      unprovenFor({ createdAt: new Date(Date.now() - seconds * 1_000) });
    expect([0, 20, 60, 120, 300, 86_400].map(after)).toEqual([1, 1, 3, 6, 15, 15]);
  });
});
