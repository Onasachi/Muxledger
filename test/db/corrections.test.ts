/** What operators do about events that never happened, or were not what an RPC said. */
import {
  adjust,
  assetTotals,
  assignSuspense,
  beginAttempt,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  comparedThrough,
  correctOpening,
  customerBalances,
  type Database,
  failWithdrawal,
  leaseWithdrawals,
  ledgerTotalAt,
  listSuspense,
  recordReconciliation,
  reinstateEvent,
  requestWithdrawal,
  rewindCursor,
  SUSPENSE,
  sendingStopped,
  transfer,
  voidEvent,
} from '@muxledger/core';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { accountAddress, Books } from '../helpers/fixtures.js';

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

const balances = async (b: Books, customer: Customer) =>
  (await customerBalances(db, b.tenant.id, customer.id))[0]!;
const balanceOf = async (b: Books, id: string) =>
  (await customerBalances(db, b.tenant.id, id))[0]!.balance;
const totals = (b: Books) => assetTotals(db, b.tenant.id, b.asset.id);
const move = (b: Books, from: string, to: string, amount: bigint) =>
  db.tx((tx) => transfer(tx, b.tenant.id, { from, to, asset: b.asset.id, amount }));
/** The chain, at its tip, has not seen the nonce of a payout. */
const undo = (
  b: Books,
  eventId: string,
  direction: 'in' | 'out' = 'in',
  payout: { spent: boolean; ledger: number } | null = { spent: false, ledger: b.ledger },
) =>
  db.tx((tx) =>
    voidEvent(tx, b.tenant.id, {
      eventId,
      direction,
      reason: 'INC-20',
      actor: 'cli:ops',
      ...(payout && { payout }),
    }),
  );
const mismatch = async (b: Books, onChain: bigint) =>
  (await recordReconciliation(db, b.asset, { onChain, ledgerSeq: b.ledger })).status;

describe('an adjustment', () => {
  it('with a key is made once, however often it is asked for', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const take = (amount: bigint, key?: string, to = SUSPENSE) =>
      db.tx((tx) =>
        adjust(tx, b.tenant.id, {
          asset: 'USDC',
          from: c.id,
          to,
          amount,
          reason: 'tx ab12',
          actor: 'cli:ops',
          ...(key !== undefined && { key }),
        }),
      );
    const first = await take(40n, 'ab12');
    expect(first.repeated).toBe(false);
    expect(await take(40n, 'ab12')).toEqual({ ...first, repeated: true });
    expect(await balanceOf(b, c.id)).toBe(60n);
    // Two at the same time, too.
    const both = await Promise.all([take(1n, 'cd34'), take(1n, 'cd34')]);
    expect(both.map((r) => r.repeated).sort()).toEqual([false, true]);
    expect(await balanceOf(b, c.id)).toBe(59n);
    // For one thing.
    await expect(take(41n, 'ab12')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(take(40n, 'ab12', 'fees')).rejects.toMatchObject({ code: 'invalid_request' });
    // And without one every time.
    await take(1n);
    await take(1n);
    expect(await balanceOf(b, c.id)).toBe(57n);
  });
});

describe('an event that never happened', () => {
  it('is undone where it was booked', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const invented = await b.deposit(c, 40n);
    const stray = await b.deposit(null, 7n);
    expect(await mismatch(b, 100n)).toBe('mismatch');
    expect(await undo(b, invented.id)).toEqual({ fromCustomer: 40n, suspense: 0n, unfunded: [] });
    expect(await undo(b, stray.id)).toEqual({ fromCustomer: 0n, suspense: -7n, unfunded: [] });
    expect(await mismatch(b, 100n)).toBe('ok');
    expect(await balanceOf(b, c.id)).toBe(100n);
    expect(await totals(b)).toMatchObject({ suspense: 0n, world: -100n });
    // As of its own ledger, too.
    expect(await ledgerTotalAt(db, b.tenant.id, b.asset.id, invented.ledger)).toBe(100n);

    // Once, and it does not come back when the RPC repeats itself.
    await expect(undo(b, invented.id)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await b.ingest([invented, stray])).toEqual(['duplicate', 'duplicate']);
    await expect(undo(b, 'nothing')).rejects.toMatchObject({ code: 'not_found' });
    const { rows } = await db.query<{ target: string }>(
      `SELECT target FROM audit_log WHERE tenant_id = $1 AND action = 'event.voided' ORDER BY id`,
      [b.tenant.id],
    );
    expect(rows.map((r) => r.target)).toEqual([invented.id, stray.id]);
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
  });

  it('leaves in suspense what the customer no longer has', async () => {
    const b = await Books.create(db);
    const [c, friend] = [await b.customer(), await b.customer()];
    const invented = await b.deposit(c, 100n);
    await move(b, c.id, friend.id, 60n);
    const signed = await b.withdraw(c, 10n);
    await b.attempt(signed); // nothing can be done about it, so it is not there either
    // This one would go out as soon as the books match.
    const queued = await b.withdraw(c, 5n);
    expect(await undo(b, invented.id)).toEqual({
      fromCustomer: 25n,
      suspense: -75n,
      unfunded: [queued.id, signed.id],
    });
    expect(await balances(b, c)).toMatchObject({ balance: 15n, held: 15n, available: 0n });
    await expect(b.attempt(queued)).rejects.toThrow('attempt refused');
    await b.fail(queued, 'cancelled', 'INC-20');
    expect(await balances(b, c)).toMatchObject({ balance: 10n, held: 10n, available: 0n });
    expect(await totals(b)).toMatchObject({ suspense: -70n, world: 0n, customers: 70n });
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
  });

  it('is undone after it was assigned', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const invented = await b.deposit(null, 30n);
    const assign = { id: invented.id, customerId: c.id, actor: 'ops' };
    await db.tx((tx) => assignSuspense(tx, b.tenant.id, assign));
    expect(await undo(b, invented.id)).toMatchObject({ fromCustomer: 30n, suspense: 0n });
    expect(await totals(b)).toMatchObject({ suspense: 0n, customers: 0n, world: 0n });
  });

  it('gives back an outflow, and even a payout', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const outflow = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 5n,
      spentNonces: [],
    });
    await b.ingest([outflow]);
    expect(await undo(b, outflow.id, 'out')).toMatchObject({ fromCustomer: 0n, suspense: 5n });
    expect(await totals(b)).toMatchObject({ suspense: 0n, world: -100n });

    await b.resume();
    const w = await b.withdraw(c, 40n, { fee: 2n });
    const attempt = await b.attempt(w);
    const lie = b.payoutEvent(w, attempt.nonce);
    await b.ingest([lie]);
    // It may happen yet, as long as its signature is valid. Ingestion does not decide that.
    await expect(undo(b, lie.id, 'out', null)).rejects.toThrow('was not asked');
    await expect(undo(b, lie.id, 'out')).rejects.toThrow('can still be made until ledger');
    b.ledger = attempt.expirationLedger - 1;
    await expect(undo(b, lie.id, 'out')).rejects.toThrow('can still be made until ledger');
    b.ledger = lie.ledger + 59;
    await expect(undo(b, lie.id, 'out')).rejects.toThrow('can still be made until ledger');
    b.ledger += 1;
    // The payout was booked. The money turns up in suspense, for whoever makes it good.
    expect(await undo(b, lie.id, 'out')).toMatchObject({ fromCustomer: 0n, suspense: 40n });
    expect(await mismatch(b, 100n)).toBe('ok');
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: SUSPENSE,
        to: c.id,
        amount: 40n,
        reason: 'INC-20',
        actor: 'cli:ops',
      }),
    );
    expect(await balanceOf(b, c.id)).toBe(98n);
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
  });

  it('makes room for what really happened there', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const wrong = await b.deposit(c, 1_000n);
    const right = { ...wrong, amount: 10n };
    await expect(b.ingest([right])).rejects.toThrow('not what it was');
    await undo(b, wrong.id);
    expect(await b.ingest([right])).toEqual(['credited']);
    expect(await b.ingest([right])).toEqual(['duplicate']);
    expect(await b.ingest([wrong])).toEqual(['duplicate']);
    expect(await balanceOf(b, c.id)).toBe(10n);
    expect(await mismatch(b, 10n)).toBe('ok');
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
  });

  it('is announced, and so is what is booked in its place', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const wrong = await b.deposit(c, 1_000n);
    await undo(b, wrong.id);
    await b.ingest([{ ...wrong, amount: 10n }]);
    const outbox = await b.outbox();
    expect(outbox.map((o) => [o.type, o.data['amount']])).toEqual([
      ['deposit.credited', '1000'],
      ['event.voided', '1000'],
      ['deposit.credited', '10'],
    ]);
    expect(outbox[1]!.data).toMatchObject({
      event_id: wrong.id,
      direction: 'in',
      was: 'credited',
      customer_id: c.id,
      external_ref: c.externalRef,
      asset: 'USDC',
      from_customer: '1000',
      suspense: '0',
      reason: 'INC-20',
    });
    const { rows } = await db.query<{ n: string }>(
      'SELECT count(DISTINCT event_id) AS n FROM outbox WHERE tenant_id = $1',
      [b.tenant.id],
    );
    expect(rows[0]!.n).toBe('3');
  });

  it('leaves room for a deposit in suspense that can be assigned', async () => {
    for (const assignedBefore of [false, true]) {
      const b = await Books.create(db);
      const c = await b.customer();
      const wrong = await b.deposit(null, 1_000n);
      const assign = () =>
        db.tx((tx) =>
          assignSuspense(tx, b.tenant.id, { id: wrong.id, customerId: c.id, actor: 'ops' }),
        );
      if (assignedBefore) await assign();
      await undo(b, wrong.id);
      await expect(assign()).rejects.toMatchObject({ code: 'suspense_not_found' });
      await b.ingest([{ ...wrong, amount: 10n }]);
      expect(await listSuspense(db, b.tenant.id, { limit: 10, status: 'open' })).toMatchObject([
        { id: wrong.id, amount: 10n },
      ]);
      await assign();
      expect(await balanceOf(b, c.id)).toBe(10n);
    }
  });

  it.each([
    ['the sender', { from: accountAddress() }],
    ['the type', { type: 'mint' as const, from: null }],
  ])('can be one that the RPC got %s of wrong', async (_, wrong) => {
    const b = await Books.create(db);
    const c = await b.customer();
    const right = b.event({ amount: 5n, toMuxedId: c.muxedId });
    await b.ingest([{ ...right, ...wrong }]);
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, right.ledger - 1));
    await expect(b.ingest([right])).rejects.toThrow('not what it was');
    await undo(b, right.id);
    expect(await b.ingest([right])).toEqual(['credited']);
    expect(await balanceOf(b, c.id)).toBe(5n);
    expect(await mismatch(b, 5n)).toBe('ok');
  });

  it.each([
    ['the recipient', { to: accountAddress() }],
    ['the nonces', { spentNonces: [] as bigint[] }],
  ])('can be an outflow that the RPC got %s of wrong', async (_, wrong) => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const { nonce } = await b.attempt(w);
    const right = b.payoutEvent(w, nonce);
    expect(await b.ingest([{ ...right, ...wrong }])).toEqual(['unexpected']);
    await undo(b, right.id, 'out');
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, right.ledger - 1));
    expect(await b.ingest([right])).toEqual(['settled']);
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await mismatch(b, 60n)).toBe('ok');
  });

  it('can be an outflow that the RPC got the type of wrong', async () => {
    const b = await Books.create(db);
    await b.deposit(await b.customer(), 100n);
    const right = b.event({
      type: 'clawback',
      from: b.tenant.account,
      to: null,
      amount: 5n,
      spentNonces: [],
    });
    expect(await b.ingest([{ ...right, type: 'burn' }])).toEqual(['unexpected']);
    await undo(b, right.id, 'out');
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, right.ledger - 1));
    expect(await b.ingest([right])).toEqual(['unexpected']);
    expect(await mismatch(b, 95n)).toBe('ok');
  });

  it('has its ledger compared with the chain again, and so does one that happened after all', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const event = await b.deposit(c, 100n);
    b.ledger += 5;
    await b.ingest([], b.ledger);
    const w = await b.withdraw(c, 1n);
    await b.reconcile();
    expect(await b.backed(w)).toBe(true);
    expect(await b.fail(w)).toBe('failed');
    expect(await comparedThrough(db, b.asset)).toBe(b.ledger);

    await undo(b, event.id);
    expect(await comparedThrough(db, b.asset)).toBe(event.ledger - 1);
    // Nobody noticed that it had happened.
    await b.reconcile();
    expect(await comparedThrough(db, b.asset)).toBe(b.ledger);
    await db.tx((tx) =>
      reinstateEvent(tx, b.tenant.id, {
        eventId: event.id,
        direction: 'in',
        reason: 'INC-22',
        actor: 'cli:ops',
      }),
    );
    expect(await comparedThrough(db, b.asset)).toBe(event.ledger - 1);
    expect(await b.ingest([event], b.ledger)).toEqual(['credited']);
  });

  it('can turn out to have happened', async () => {
    const b = await Books.create(db);
    const [c, other] = [await b.customer(), await b.customer()];
    await b.deposit(other, 500n);
    const real = await b.deposit(c, 100n);
    await b.reconcile();
    await undo(b, real.id);
    expect(await mismatch(b, 600n)).toBe('mismatch');
    const again = async () => {
      await db.tx((tx) => rewindCursor(tx, b.tenant.id, real.ledger - 1));
      return b.ingest([real]);
    };
    expect(await again()).toEqual(['duplicate']);
    const reinstate = (eventId = real.id) =>
      db.tx((tx) =>
        reinstateEvent(tx, b.tenant.id, {
          eventId,
          direction: 'in',
          reason: 'INC-22',
          actor: 'cli:ops',
        }),
      );
    await reinstate();
    expect(await again()).toEqual(['credited']);
    expect(await balanceOf(b, c.id)).toBe(100n);
    expect(await mismatch(b, 600n)).toBe('ok');
    expect((await b.outbox()).map((o) => o.type)).toEqual([
      'deposit.credited',
      'deposit.credited',
      'event.voided',
      'reconciliation.mismatch',
      'deposit.credited',
    ]);
    // It can be undone again, and that holds until it is taken back again.
    await undo(b, real.id);
    expect(await again()).toEqual(['duplicate']);
    await expect(reinstate('nothing')).rejects.toMatchObject({ code: 'invalid_request' });
    const { rows } = await db.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'event.%' ORDER BY id`,
      [b.tenant.id],
    );
    expect(rows.map((r) => r.action)).toEqual(['event.voided', 'event.reinstated', 'event.voided']);
    // Nobody but somebody at the command line does that.
    for (const role of ['api', 'ingestor', 'withdrawals', 'reconciler'] as const) {
      await expect(
        as(role).query('UPDATE chain_events SET void_lifted = true WHERE tenant_id = $1', [
          b.tenant.id,
        ]),
      ).rejects.toThrow('permission denied');
    }
    await expect(
      owner.query(`UPDATE chain_events SET void_lifted = true WHERE event_id = $1`, [
        (await b.deposit(c, 1n)).id,
      ]),
    ).rejects.toThrow('cannot be reinstated');
  });

  it('does not pay whoever asks while it is undone', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const invented = await b.deposit(c, 100n);
    let voided: Promise<unknown> = Promise.resolve();
    const w = await db.tx(async (tx) => {
      const requested = await requestWithdrawal(tx, b.tenant.id, {
        customerId: c.id,
        asset: b.asset.id,
        amount: 100n,
        destination: accountAddress(),
        idempotencyKey: 'x',
      });
      voided = undo(b, invented.id);
      await new Promise((resolve) => setTimeout(resolve, 300)); // it is about to commit
      return requested;
    });
    expect(await voided).toEqual({ fromCustomer: 0n, suspense: -100n, unfunded: [w.id] });
    await expect(b.attempt(w)).rejects.toThrow('attempt refused');
    expect(await b.fail(w)).toBe('failed');
    expect(await balanceOf(b, c.id)).toBe(0n);
    expect(await totals(b)).toMatchObject({ suspense: 0n, world: 0n });
  });

  it('does not pay again a payout that was signed on the strength of it', async () => {
    const b = await Books.create(db);
    const [c, other] = [await b.customer(), await b.customer()];
    await b.deposit(other, 1_000n);
    const invented = await b.deposit(c, 100n);
    const w = await b.withdraw(c, 60n);
    const attempt = await b.attempt(w, 20);
    const second = await b.withdraw(c, 30n);
    await b.attempt(second, 20);
    expect(await undo(b, invented.id)).toEqual({
      fromCustomer: 10n,
      suspense: -90n,
      unfunded: [second.id, w.id],
    });
    // Its signature dies, and the books are right again.
    b.ledger = attempt.expirationLedger;
    await b.ingest([], b.ledger);
    expect(await mismatch(b, 1_000n)).toBe('ok');
    await b.compared();
    await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }));
    expect((await b.reload(w)).status).toBe('pending');
    const again = db.tx((tx) =>
      beginAttempt(tx, {
        withdrawal: w,
        tip: b.ledger,
        signedLedger: b.ledger,
        expirationLedger: b.ledger + 60,
        func: 'f',
        auth: 'a',
      }),
    );
    expect(await again).toBeNull();
    expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
    const leased = await leaseWithdrawals(db, { limit: 100, leaseSeconds: 1 });
    expect(leased.map((x) => x.id)).not.toContain(w.id);
    // Whoever cancels it takes the money back, and nobody else can.
    const asWorker = as('withdrawals').tx((tx) =>
      failWithdrawal(
        tx,
        w.id,
        { code: 'x', message: 'x' },
        {
          unspentAt: b.ledger,
          signatureLedgers: 0,
        },
      ),
    );
    await expect(asWorker).rejects.toThrow('permission denied');
    expect(await b.fail(w, 'cancelled')).toBe('failed');
    expect(await balances(b, c)).toMatchObject({ balance: 30n, held: 30n });
    expect(await assetTotals(db, b.tenant.id, b.asset.id)).toMatchObject({ suspense: -30n });
    // The other one lands after all. Then the money is gone.
    await b.ingest([b.payoutEvent(second, second.nonce)]);
    expect(await balances(b, c)).toMatchObject({ balance: 0n, held: 0n });
    expect(await assetTotals(db, b.tenant.id, b.asset.id)).toMatchObject({ suspense: -30n });
  });

  it('can be an opening balance, as long as the books never matched', async () => {
    const b = await Books.create(db, { openingBalance: 500n });
    expect(await mismatch(b, 480n)).toBe('mismatch');
    const correct = (onChain: bigint, ledgerSeq = b.ledger) =>
      db.tx((tx) =>
        correctOpening(tx, b.asset, { onChain, ledgerSeq, reason: 'INC-21', actor: 'cli:ops' }),
      );
    // Two at once do it once.
    const both = await Promise.all([correct(480n), correct(480n)]);
    expect(both.sort()).toEqual([-20n, 0n]);
    expect(await mismatch(b, 480n)).toBe('ok');
    expect(await assetTotals(db, b.tenant.id, b.asset.id)).toMatchObject({
      suspense: 480n,
      world: -480n,
    });
    // From here on, a difference is something that happened.
    await expect(correct(1n)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('is not made good by a wrong opening balance', async () => {
    const b = await Books.create(db, { openingBalance: 500n });
    const c = await b.customer();
    const invented = await b.deposit(c, 400n);
    expect(await mismatch(b, 500n)).toBe('mismatch');
    const correct = () =>
      db.tx((tx) =>
        correctOpening(tx, b.asset, {
          onChain: 500n,
          ledgerSeq: b.ledger,
          reason: 'INC-21',
          actor: 'cli:ops',
        }),
      );
    // The difference may be that deposit.
    await expect(correct()).rejects.toThrow('not been found to be those on the chain');
    await undo(b, invented.id);
    await b.compared();
    expect(await correct()).toBe(0n);
    expect(await mismatch(b, 500n)).toBe('ok');
  });
});
