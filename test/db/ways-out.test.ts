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
  type Customer,
  checkInvariants,
  createAsset,
  type Database,
  getCursor,
  getWithdrawal,
  ledgerSink,
  listBookings,
  listSuspense,
  owedBy,
  type PoolEvent,
  pauseWithdrawals,
  reinstateEvent,
  resumeWithdrawals,
  rewindCursor,
  setAssetEnabled,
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
  availableOf,
  balanceOf,
  complaints,
  happens,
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

/** As `event void` does: the chain is asked about the nonce of a payout. */
async function undo(s: Scene, eventId: string, direction: 'in' | 'out' = 'in') {
  const { b, honest } = s;
  const [booked] = await listBookings(db, b.tenant.id, eventId, direction);
  const payout = booked?.withdrawalId
    ? await getWithdrawal(db, b.tenant.id, booked.withdrawalId)
    : null;
  return db.tx((tx) =>
    voidEvent(tx, b.tenant.id, {
      eventId,
      direction,
      reason: 'INC-40',
      actor: 'cli:ops',
      ...(payout && { payout: { spent: honest.spent.has(payout.nonce), ledger: honest.ledger } }),
    }),
  );
}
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
    expect(await undo(s, real.id)).toEqual({ fromCustomer: 0n, suspense: 0n, unfunded: [] });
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
    // Nobody knows whether it was signed. So the chain decides when it cannot be made any more.
    expect(await refusal(undo(s, real.id, 'out'))).toContain(
      `can still be made until ledger ${real.ledger + 60}`,
    );
    passes(s, real.ledger + 60);
    expect(await undo(s, real.id, 'out')).toMatchObject({ suspense: 600n });
    await waited(s, '1 day');
    await ingest.pollOnce();
    expect((await b.reload(mine)).status).toBe('confirmed');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // The victim gets it back.
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: 'suspense',
        to: victim.id,
        amount: 600n,
        reason: 'INC-40',
        actor: 'cli:ops',
      }),
    );
    expect(await availableOf(s, victim)).toBe(1_000n);
    expect(honest.spent.has(theirs.nonce)).toBe(false);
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
    // Nothing to wait for: it was made, and cannot be again.
    expect(await undo(s, id, 'out')).toMatchObject({ suspense: 600n });
    await back(s, ledger - 1);
    await ingest.pollOnce();
    // The books know that it is over, so this one is not. But it is what it cost.
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await availableOf(s, victim)).toBe(400n);
    expect(await b.resume()).toBe(true);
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
    passes(s, landed.ledger + 100);
    await undo(s, landed.id, 'out');
    await waited(s, '1 day');
    await ingest.pollOnce();
    expect((await b.reload(mine)).status).toBe('confirmed');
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
    expect(await undo(s, real.id)).toEqual({ fromCustomer: 0n, suspense: -100n, unfunded: [] });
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
    expect(await undo(s, real.id)).toEqual({ fromCustomer: 40n, suspense: -60n, unfunded: [] });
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
    const { accountId: account } = await b.withdraw(friend, 1n).then(async (w) => {
      expect(await owedBy(db, w.accountId)).toBe(0n);
      const { rows } = await db.query<{ id: string }>(
        'SELECT id FROM ledger_accounts WHERE customer_id = $1',
        [thief.id],
      );
      return { accountId: rows[0]!.id };
    });
    expect(await owedBy(db, account)).toBe(150n);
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
    await expect(b.withdraw(thief, 8n)).rejects.toMatchObject({ code: 'insufficient_funds' });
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
    // Suspense has enough to bear it.
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: s.victim.id,
        to: 'suspense',
        amount: 900n,
        reason: 'x',
        actor: 'x',
      }),
    );
    happens(s, theft(s, 1n));
    await ingest.pollOnce();
    const shown = (await b.tenantNow()).withdrawalsPausedAt!;
    // Meanwhile the operator key is stolen.
    happens(s, theft(s, 500n));
    await ingest.pollOnce();
    await verdict(s);
    await expect(resume(s, shown)).rejects.toMatchObject({ code: 'withdrawals_paused' });
    const now = (await b.tenantNow()).withdrawalsPausedAt!;
    expect(await resume(s, now)).toBe(true);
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
