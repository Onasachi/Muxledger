/**
 * What was lost has to be borne by somebody, and somebody says by whom. Until then payouts stay
 * stopped, whatever else there is: money that happens to lie in suspense does not make up for it.
 */
import { randomUUID } from 'node:crypto';
import {
  accountId,
  adjust,
  audit,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  correctOpening,
  createAsset,
  type Database,
  leaseWithdrawals,
  listLosses,
  liveAttempt,
  owedBy,
  type PoolEvent,
  reinstateEvent,
  resumeWithdrawals,
  rewindCursor,
  sendingStopped,
  shortfalls,
  transfer,
  type Unspent,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, ingestor, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, Books, contractId } from '../helpers/fixtures.js';
import {
  accountsOf,
  availableOf,
  balanceOf,
  follows,
  happens,
  insertLegs,
  isHonestAgain,
  look,
  passes,
  type Scene,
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

/** A pool that held something when its asset was listed, and 1,000 of a victim's. */
async function scene(opening = 0n): Promise<Scene> {
  await db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`);
  const b = await Books.create(db, { openingBalance: opening });
  const [victim, thief] = [await b.customer(), await b.customer()];
  const [honest, liar] = [FakeRpc.of(b), FakeRpc.of(b)];
  for (const rpc of [honest, liar]) rpc.balance = () => opening;
  liar.operator = honest.operator;
  const ingest = ingestor(as('ingestor'), b.tenant, liar);
  const reconcile = reconciler(as('reconciler'), honest);
  const s: Scene = { db, b, victim, thief, honest, liar, ingest, reconcile };
  happens(s, b.event({ amount: 1_000n, toMuxedId: victim.muxedId }));
  await ingest.pollOnce();
  expect(await verdict(s)).toMatchObject({ status: 'ok' });
  return s;
}

async function claimed(s: Scene, event: PoolEvent): Promise<PoolEvent> {
  s.liar.events.push(event);
  passes(s, s.b.ledger);
  await s.ingest.pollOnce();
  return event;
}
const move = ({ b }: Scene, from: Customer, to: Customer, amount: bigint) =>
  as('api').tx((tx) =>
    transfer(tx, b.tenant.id, { from: from.id, to: to.id, asset: b.asset.id, amount }),
  );
const undo = ({ b }: Scene, event: PoolEvent) =>
  db.tx((tx) =>
    voidEvent(tx, b.tenant.id, {
      eventId: event.id,
      direction: event.to === b.tenant.account ? 'in' : 'out',
      reason: 'INC-50',
      actor: 'cli:ops',
    }),
  );
const charge = ({ b }: Scene, from: string, to: string, amount: bigint, about?: string) =>
  db.tx((tx) =>
    adjust(tx, b.tenant.id, {
      asset: 'USDC',
      from,
      to,
      amount,
      reason: 'INC-50',
      actor: 'cli:ops',
      ...(about && { for: about }),
    }),
  );
/** Through the API, which cannot insist. */
const resume = async ({ b }: Scene): Promise<boolean | string> => {
  const seen = (await b.tenantNow()).withdrawalsPausedAt!;
  return as('api')
    .tx((tx) => resumeWithdrawals(tx, b.tenant.id, 'api_key:1', seen))
    .catch((error: { code: string }) => error.code);
};
const readAgain = async (s: Scene, from: number) => {
  await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, from, s.honest.ledger));
  await s.ingest.pollOnce();
  passes(s, s.b.ledger + 1);
  await s.ingest.pollOnce();
};
const suspenseOf = async (s: Scene): Promise<bigint> => {
  const { suspense } = await accountsOf(s);
  const { rows } = await db.query<{ balance: string }>(
    'SELECT balance FROM ledger_accounts WHERE id = $1',
    [suspense],
  );
  return BigInt(rows[0]!.balance);
};

describe.each([0n, 900n, 5_000n])('in a pool that held %s before,', (opening) => {
  it('invented money is not paid out unless somebody insists', async () => {
    const s = await scene(opening);
    const { b, thief } = s;
    const friend = await b.customer();
    const lie = await claimed(s, b.event({ amount: 900n, toMuxedId: thief.muxedId }));
    await move(s, thief, friend, 900n);
    const w = await b.withdraw(friend, 900n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    // The runbook, to the letter.
    isHonestAgain(s);
    expect(await undo(s, lie)).toMatchObject({ fromCustomer: 0n, unfunded: [] });
    await readAgain(s, lie.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await resume(s)).toBe('books_short');
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 900n }]);
    expect(await listLosses(db, b.tenant.id)).toEqual([
      {
        eventId: lie.id,
        what: 'deposit undone',
        asset: 'USDC',
        contract: b.asset.contract,
        customerId: thief.id,
        externalRef: thief.externalRef,
        short: 900n,
        owed: 900n,
        payouts: [],
      },
    ]);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    // Whoever has it gives it back. Then nothing is missing.
    expect(await b.fail(w)).toBe('failed');
    expect(await charge(s, friend.id, 'suspense', 900n, lie.id)).toMatchObject({
      repaid: 900n,
      settled: [{ eventId: lie.id, amount: 900n }],
    });
    expect(await resume(s)).toBe(true);
    expect(await suspenseOf(s)).toBe(opening);
    // (Whoever spent it owes it all the same.)
    expect(await listLosses(db, b.tenant.id)).toMatchObject([{ short: 0n, owed: 900n }]);
  });

  it('a theft stays a theft until somebody bears it', async () => {
    const s = await scene(opening);
    const { b, victim } = s;
    const theft = (amount: bigint) =>
      b.event({ from: b.tenant.account, to: accountAddress(), amount, spentNonces: [] });
    const [first, second] = [theft(300n), theft(400n)];
    happens(s, first, second);
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await resume(s)).toBe('books_short');
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.what, l.short])).toEqual([
      ['outflow', 300n],
      ['outflow', 400n],
    ]);
    // One by one, as somebody says.
    expect(await charge(s, victim.id, 'suspense', 100n, second.id)).toMatchObject({
      settled: [{ eventId: second.id, amount: 100n }],
    });
    expect((await listLosses(db, b.tenant.id)).map((l) => l.short)).toEqual([300n, 300n]);
    await charge(s, victim.id, 'suspense', 300n, first.id);
    expect(await resume(s)).toBe('books_short');
    // No more than is missing of it.
    await expect(charge(s, victim.id, 'suspense', 301n, second.id)).rejects.toThrow(
      'no more than 300 is missing of event',
    );
    await charge(s, victim.id, 'suspense', 300n, second.id);
    await expect(charge(s, victim.id, 'suspense', 1n, second.id)).rejects.toThrow(
      'nothing is missing of event',
    );
    expect(await resume(s)).toBe(true);
    expect(await suspenseOf(s)).toBe(opening);
    expect(await balanceOf(s, victim)).toBe(300n);
    // Nothing is missing, and nobody is asked what for.
    await charge(s, victim.id, 'suspense', 50n);
    expect(await suspenseOf(s)).toBe(opening + 50n);
  });

  it('nobody bears anything by accident', async () => {
    const s = await scene(opening);
    const { b, victim } = s;
    const other = await b.customer();
    const theft = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 300n,
      spentNonces: [],
    });
    happens(s, theft);
    await s.ingest.pollOnce();
    // A deposit was assigned to the wrong customer, and is moved by way of suspense.
    await expect(charge(s, victim.id, 'suspense', 300n)).rejects.toThrow(
      'say which event this is for, or that it is for nothing',
    );
    expect(await charge(s, victim.id, 'suspense', 300n, 'nothing')).toMatchObject({ settled: [] });
    expect(await resume(s)).toBe('books_short');
    expect((await charge(s, 'suspense', other.id, 300n)).settled).toEqual([]);
    expect(await balanceOf(s, other)).toBe(300n);
    expect(await resume(s)).toBe('books_short');
    // Nor is anything settled by what goes somewhere else.
    await expect(charge(s, victim.id, 'fees', 300n, theft.id)).rejects.toThrow(
      'settled by paying into suspense',
    );
    await expect(charge(s, victim.id, 'suspense', 1n, 'x')).rejects.toThrow('nothing is missing');
  });

  it('what it held can bear a loss, if somebody says so', async () => {
    const s = await scene(opening);
    const { b } = s;
    const theft = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 700n,
      spentNonces: [],
    });
    happens(s, theft);
    await s.ingest.pollOnce();
    // It is the business's, and there for the taking, as it was before.
    const own = opening < 700n ? opening : 700n;
    await expect(charge(s, 'suspense', 'fees', opening + 1n)).rejects.toMatchObject({
      code: 'insufficient_funds',
    });
    if (own > 0n) {
      await charge(s, 'suspense', 'fees', own);
      expect(await resume(s)).toBe('books_short');
      await charge(s, 'fees', 'suspense', own, theft.id);
    }
    expect(await resume(s)).toBe(own === 700n ? true : 'books_short');
    expect(await shortfalls(db, b.tenant.id)).toEqual(
      own === 700n ? [] : [expect.objectContaining({ short: 700n - own })],
    );
  });

  it('what waits to be assigned belongs to whoever sent it, and bears nothing', async () => {
    const s = await scene(opening);
    const { b } = s;
    happens(
      s,
      b.event({ amount: 800n }),
      b.event({ from: b.tenant.account, to: accountAddress(), amount: 700n, spentNonces: [] }),
    );
    await s.ingest.pollOnce();
    expect(await suspenseOf(s)).toBe(opening + 100n);
    expect(await resume(s)).toBe('books_short');
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 700n }]);
    await expect(charge(s, 'suspense', 'fees', opening + 1n)).rejects.toMatchObject({
      code: 'insufficient_funds',
    });
  });
});

describe('what somebody else has borne', () => {
  /** A victim who passed on in good faith what never came, while their own payout is signed. */
  async function passedOn() {
    const s = await scene();
    const { b, victim } = s;
    const friend = await b.customer();
    happens(s, b.event({ amount: 2_000n, toMuxedId: friend.muxedId }));
    await s.ingest.pollOnce();
    await charge(s, friend.id, 'fees', 1_000n);
    await verdict(s);
    const w = await b.withdraw(victim, 1_000n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const gift = b.event({ amount: 900n, toMuxedId: victim.muxedId });
    await claimed(s, gift);
    await move(s, victim, friend, 900n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    expect(await undo(s, gift)).toMatchObject({ suspense: -900n, unfunded: [w.id] });
    await readAgain(s, gift.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await resume(s)).toBe('books_short');
    return { ...s, s, friend, w, gift };
  }

  it.each(['whoever has it', 'fees'])('is no reason to pay it out (borne by %s)', async (who) => {
    const { s, b, victim, friend, w, gift } = await passedOn();
    const payer = who === 'fees' ? 'fees' : friend.id;
    expect(await charge(s, payer, 'suspense', 900n, gift.id)).toMatchObject({ repaid: 900n });
    expect(await owedBy(db, w.accountId)).toBe(900n);
    expect(await resume(s)).toBe(true);
    // It was passed on, and it was 900 of what they have. So it is not made when its signature has
    // expired.
    await follows(s, 130);
    await verdict(s);
    const attempt = (await liveAttempt(db, w.id))!;
    expect(await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }))).toBe(true);
    expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect(await listLosses(db, b.tenant.id)).toMatchObject([
      { eventId: gift.id, short: 0n, owed: 900n, payouts: [w.id] },
    ]);
    // What it held is taken back when it is cancelled, and whoever has borne it can have that.
    expect(await b.fail(w)).toBe('failed');
    expect(await availableOf(s, victim)).toBe(100n);
    expect(await suspenseOf(s)).toBe(900n);
    await charge(s, 'suspense', payer, 900n);
    expect(await suspenseOf(s)).toBe(0n);
    expect(await balanceOf(s, friend)).toBe(1_900n);
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
  });

  it('is given to whoever spent it, if it is to be paid out', async () => {
    const { s, b, victim, friend, w, gift } = await passedOn();
    // What was passed on comes back, and they pay it back.
    await charge(s, friend.id, victim.id, 900n);
    expect(await sendingStopped(db, w.id)).not.toBeNull();
    await charge(s, victim.id, 'suspense', 900n, gift.id);
    expect(await owedBy(db, w.accountId)).toBe(0n);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect(await resume(s)).toBe(true);
    await follows(s, 130);
    await verdict(s);
    const attempt = (await liveAttempt(db, w.id))!;
    expect(await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }))).toBe(true);
    expect(await sendingStopped(db, w.id)).toBeNull();
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    expect(await balanceOf(s, victim)).toBe(1_000n);
    expect(await balanceOf(s, friend)).toBe(1_000n);
    expect(await suspenseOf(s)).toBe(0n);
  });

  it('is there to be given back, when it turns out to have been real', async () => {
    const { s, b, victim, friend, gift, w } = await passedOn();
    await charge(s, friend.id, 'suspense', 900n, gift.id);
    expect(await resume(s)).toBe(true);
    // It was RECONCILE_RPC_URL that was wrong.
    happens(s, gift);
    const which = { eventId: gift.id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    await readAgain(s, gift.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Who had spent it does not have it, and who was charged for it can be given that back.
    expect(await balanceOf(s, victim)).toBe(1_000n);
    expect(await suspenseOf(s)).toBe(900n);
    await charge(s, 'suspense', friend.id, 900n);
    expect(await balanceOf(s, friend)).toBe(1_900n);
    expect(await suspenseOf(s)).toBe(0n);
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    expect((await b.reload(w)).status).toBe('submitted');
  });

  it('counts once, if its customer has paid a part of it back', async () => {
    const { s, b, victim, friend, gift } = await passedOn();
    happens(s, b.event({ amount: 300n, toMuxedId: victim.muxedId }));
    await s.ingest.pollOnce();
    await charge(s, victim.id, 'suspense', 300n, gift.id);
    await expect(charge(s, friend.id, 'suspense', 900n, gift.id)).rejects.toThrow(
      'no more than 600',
    );
    await charge(s, friend.id, 'suspense', 600n, gift.id);
    expect(await suspenseOf(s)).toBe(0n);
    // They still owe what somebody else has borne, and can pay that as well.
    expect(await listLosses(db, b.tenant.id)).toMatchObject([{ short: 0n, owed: 600n }]);
    happens(s, gift);
    const which = { eventId: gift.id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    await readAgain(s, gift.ledger - 1);
    // 900 came, they had spent 900, and have paid 300 of that back.
    expect(await balanceOf(s, victim)).toBe(1_300n);
    expect(await suspenseOf(s)).toBe(600n);
    await charge(s, 'suspense', friend.id, 600n);
    expect(await balanceOf(s, friend)).toBe(1_900n);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
  });
});

describe('what never came, and is still there,', () => {
  /** Invented, and asked for. The payout is not signed, and the runbook was followed. */
  async function robbed() {
    const s = await scene();
    const { b, victim, thief } = s;
    await charge(s, victim.id, 'fees', 900n);
    const lie = await claimed(s, b.event({ amount: 900n, toMuxedId: thief.muxedId }));
    const w = await b.withdraw(thief, 900n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    expect((await undo(s, lie)).unfunded).toEqual([w.id]);
    await readAgain(s, lie.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    return { s, b, thief, lie, w };
  }

  it('is not paid out because somebody bears it too early', async () => {
    const { s, b, thief, lie, w } = await robbed();
    expect(await listLosses(db, b.tenant.id)).toMatchObject([
      { short: 900n, owed: 900n, payouts: [w.id] },
    ]);
    await charge(s, 'fees', 'suspense', 900n, lie.id);
    expect(await resume(s)).toBe(true);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect((await b.reload(w)).status).toBe('pending');
    // Nor when it is cancelled, and asked for again.
    expect(await b.fail(w)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(0n);
    await charge(s, 'suspense', 'fees', 900n);
    expect(await suspenseOf(s)).toBe(0n);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
  });

  it('is not missing any more when the payout is cancelled', async () => {
    const { s, b, thief, w } = await robbed();
    expect(await resume(s)).toBe('books_short');
    expect(await b.fail(w)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(0n);
    expect(await resume(s)).toBe(true);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
  });

  it('is not paid out because of something that was not meant for it', async () => {
    const { s, b, lie, w } = await robbed();
    const other = await b.customer();
    happens(s, b.event({ amount: 900n, toMuxedId: other.muxedId }));
    await s.ingest.pollOnce();
    await charge(s, other.id, 'suspense', 900n, 'nothing');
    await verdict(s);
    expect(await resume(s)).toBe('books_short');
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    await charge(s, 'suspense', other.id, 900n);
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.eventId, l.short])).toEqual([
      [lie.id, 900n],
    ]);
  });

  it('is not given back by whoever signs', async () => {
    const { s, b, thief, w } = await robbed();
    await follows(s, 5);
    await verdict(s);
    await expect(
      as('withdrawals').query(
        `UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`,
        [w.id],
      ),
    ).rejects.toThrow('never came');
    expect(await availableOf(s, thief)).toBe(0n);
    expect((await b.reload(w)).status).toBe('pending');
  });
});

describe('payouts of whoever owes something', () => {
  const paid = async (s: Scene, w: Withdrawal) => {
    happens(s, s.b.payoutEvent(w, w.nonce));
    await waited(s, '1 hour');
    await s.ingest.pollOnce();
    expect((await s.b.reload(w)).status).toBe('confirmed');
  };
  /**
   * They bring 100 for each, and ask for them. Then something is made up, they buy something for
   * that, and it is undone.
   */
  async function owing(amount: bigint, asked: ('waiting' | 'signed')[], fee = 0n) {
    const s = await scene();
    const { b, thief, victim } = s;
    const shop = await b.customer();
    await charge(s, victim.id, 'fees', 500n);
    happens(s, b.event({ amount: 100n * BigInt(asked.length), toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const payouts: Withdrawal[] = [];
    for (const _ of asked) payouts.push(await b.withdraw(thief, 100n - fee, { fee }));
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    for (const [i, how] of asked.entries()) {
      if (how === 'signed') expect(await look(as('withdrawals'), s, payouts[i]!.id)).toBe(1);
    }
    const lie = await claimed(s, b.event({ amount, toMuxedId: thief.muxedId }));
    await move(s, thief, shop, amount);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    const { unfunded } = await undo(s, lie);
    await readAgain(s, lie.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const heldBack = async () => {
      const { rows } = await db.query<{ payout: string; amount: string }>(
        'SELECT payout, amount FROM payouts_held_back($1)',
        [payouts[0]!.accountId],
      );
      return rows.map((r) => [payouts.findIndex((w) => w.id === r.payout), Number(r.amount)]);
    };
    const listed = async () =>
      (await listLosses(db, b.tenant.id)).map((l) => [
        Number(l.short),
        Number(l.owed),
        l.payouts.map((id) => payouts.findIndex((w) => w.id === id)),
      ]);
    const bear = (n: bigint) => charge(s, 'fees', 'suspense', n, lie.id);
    const signs = async (n: number) => look(as('withdrawals'), s, payouts[n]!.id);
    return {
      ...{ s, b, thief, lie, payouts, heldBack, listed, bear, signs },
      unfunded: unfunded.map((id) => payouts.findIndex((w) => w.id === id)),
    };
  }

  it('hold it, whichever of them was made', async () => {
    // Both are signed. The one that was asked for last holds what is owed.
    const o = await owing(100n, ['signed', 'signed']);
    const { s, b, payouts } = o;
    expect(o.unfunded).toEqual([1]);
    expect(await o.listed()).toEqual([[100, 100, [1]]]);
    // It lands all the same. The other one expires.
    await paid(s, payouts[1]!);
    expect(await o.listed()).toEqual([[100, 100, [0]]]);
    await follows(s, 130);
    await verdict(s);
    const attempt = (await liveAttempt(db, payouts[0]!.id))!;
    expect(
      await db.tx((tx) => closeDeadAttempt(tx, payouts[0]!, attempt, { ledger: b.ledger })),
    ).toBe(true);
    // Fees bear what the shop has sold something for. They still owe it.
    await o.bear(100n);
    expect(await resume(s)).toBe(true);
    await verdict(s);
    expect(await o.heldBack()).toEqual([[0, 100]]);
    expect(await sendingStopped(db, payouts[0]!.id)).toBe('its money never arrived');
    expect(await o.signs(0)).toBe(0);
    // Nor is it signed by whoever has the role.
    const sign = as('withdrawals').query(
      `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
                                        expiration_ledger, func_xdr, auth_xdr, state)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'f', 'a', 'live')`,
      [
        ...[b.tenant.id, payouts[0]!.id, payouts[0]!.nonce.toString()],
        ...[b.ledger, b.ledger + 60],
      ],
    );
    await expect(sign).rejects.toThrow('never came');
    // It is looked at again, but not all the time.
    const { rows } = await db.query<{ later: boolean }>(
      `SELECT next_attempt_at BETWEEN now() + interval '4 minutes' AND now() + interval '6 minutes' AS later
         FROM withdrawals WHERE id = $1`,
      [payouts[0]!.id],
    );
    expect(rows).toEqual([{ later: true }]);
    expect(await b.fail(payouts[0]!)).toBe('failed');
    expect(await availableOf(s, o.thief)).toBe(0n);
    expect(await o.listed()).toEqual([]);
    expect(await suspenseOf(s)).toBe(100n);
  });

  it('hold it from the last on, as far as it takes', async () => {
    const o = await owing(250n, ['waiting', 'waiting', 'waiting', 'waiting']);
    const { s, b, thief, lie, payouts } = o;
    expect(o.unfunded).toEqual([3, 2, 1]);
    expect(await o.heldBack()).toEqual([
      [3, 100],
      [2, 100],
      [1, 50],
    ]);
    expect(await o.listed()).toEqual([[250, 250, [3, 2, 1]]]);
    await o.bear(250n);
    expect(await resume(s)).toBe(true);
    await verdict(s);
    expect([await o.signs(0), await o.signs(1), await o.signs(3)]).toEqual([1, 0, 0]);
    await paid(s, payouts[0]!);
    expect(await o.heldBack()).toEqual([
      [3, 100],
      [2, 100],
      [1, 50],
    ]);
    // They pay a part of it back, and one less holds something.
    happens(s, b.event({ amount: 50n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    await charge(s, thief.id, 'suspense', 50n, lie.id);
    expect(await o.heldBack()).toEqual([
      [3, 100],
      [2, 100],
    ]);
    await verdict(s);
    expect([await o.signs(1), await o.signs(2)]).toEqual([1, 0]);
    // What is cancelled gives back what it holds, and no more.
    expect(await b.fail(payouts[3]!)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(0n);
    expect(await o.heldBack()).toEqual([[2, 100]]);
    expect(await b.fail(payouts[2]!)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(0n);
    expect(await o.heldBack()).toEqual([]);
    expect(await owedBy(db, payouts[0]!.accountId)).toBe(0n);
    await paid(s, payouts[1]!);
    // They have brought 450, and have 200 of that and what they bought for 250.
    expect(await balanceOf(s, thief)).toBe(0n);
    expect(await suspenseOf(s)).toBe(250n);
  });

  it('that hold nothing of it are theirs', async () => {
    const o = await owing(100n, ['waiting', 'waiting']);
    const { s, b, thief, payouts } = o;
    expect(o.unfunded).toEqual([1]);
    // Whoever cancels the other one gives back what they have brought.
    expect(await b.fail(payouts[0]!)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(100n);
    expect(await o.listed()).toEqual([[100, 100, [1]]]);
    // What they ask for from here on is made, if there is something to pay it with.
    await o.bear(100n);
    expect(await resume(s)).toBe(true);
    const again = await b.withdraw(thief, 100n);
    expect(await o.heldBack()).toEqual([[1, 100]]);
    await follows(s, 3);
    await verdict(s);
    expect(await o.signs(1)).toBe(0);
    expect(await look(as('withdrawals'), s, again.id)).toBe(1);
    expect(await o.signs(1)).toBe(0);
    await paid(s, again);
    expect(await o.heldBack()).toEqual([[1, 100]]);
  });

  it('give back what they hold, and no more, with their fees', async () => {
    const o = await owing(150n, ['waiting', 'waiting', 'waiting'], 10n);
    const { s, b, thief, payouts } = o;
    expect(await o.heldBack()).toEqual([
      [2, 100],
      [1, 50],
    ]);
    expect(await b.fail(payouts[1]!)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(50n);
    expect(await o.listed()).toEqual([[100, 100, [2]]]);
    expect(await b.fail(payouts[2]!)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(50n);
    expect(await o.listed()).toEqual([]);
    expect(await resume(s)).toBe(true);
    await verdict(s);
    expect(await o.signs(0)).toBe(1);
  });

  it('hold it if they can be stopped, before those that are signed', async () => {
    const o = await owing(100n, ['waiting', 'signed']);
    const { s, b, thief, payouts } = o;
    expect(o.unfunded).toEqual([0]);
    await paid(s, payouts[1]!);
    expect(await o.heldBack()).toEqual([[0, 100]]);
    await o.bear(100n);
    expect(await resume(s)).toBe(true);
    await verdict(s);
    expect(await o.signs(0)).toBe(0);
    expect(await b.fail(payouts[0]!)).toBe('failed');
    expect(await availableOf(s, thief)).toBe(0n);
  });

  it('that are signed are not sent again while they hold it', async () => {
    const o = await owing(150n, ['signed', 'signed']);
    const { s, payouts } = o;
    expect(await o.heldBack()).toEqual([
      [1, 100],
      [0, 50],
    ]);
    await o.bear(150n);
    expect(await resume(s)).toBe(true);
    for (const w of payouts) {
      expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
      await look(as('withdrawals'), s, w.id);
      expect((await s.b.reload(w)).status).toBe('submitted');
    }
  });

  it('hold it before those that are only said not to have been made', async () => {
    const s = await scene();
    const { b, thief, victim, honest } = s;
    const shop = await b.customer();
    await charge(s, victim.id, 'fees', 500n);
    // They bring 100, and ask for it. 100 more are made up, spent, and undone. Fees bear it.
    happens(s, b.event({ amount: 100n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const first = await b.withdraw(thief, 100n);
    const lie = await claimed(s, b.event({ amount: 100n, toMuxedId: thief.muxedId }));
    await move(s, thief, shop, 100n);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    expect((await undo(s, lie)).unfunded).toEqual([first.id]);
    await readAgain(s, lie.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await charge(s, 'fees', 'suspense', 100n, lie.id);
    expect(await resume(s)).toBe(true);
    // They bring 100 more, and are paid that.
    happens(s, b.event({ amount: 100n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const second = await b.withdraw(thief, 100n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, second.id)).toBe(1);
    const made = b.payoutEvent(second, second.nonce);
    happens(s, made);
    await waited(s, '1 hour');
    await s.ingest.pollOnce();
    expect((await b.reload(second)).status).toBe('confirmed');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });

    // RECONCILE_RPC_URL does not know of that, whatever it is asked, and somebody undoes it.
    const right = honest.balance;
    honest.events = honest.events.filter((e) => e.id !== made.id);
    honest.spent.delete(second.nonce);
    honest.balance = () => right() + 100n;
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, made.ledger - 1, honest.ledger));
    expect(await undo(s, made)).toMatchObject({ reopened: second.id, unfunded: [first.id] });
    s.liar.events = s.liar.events.filter((e) => e.id !== made.id);
    await follows(s, 130);
    await verdict(s);
    await look(as('withdrawals'), s, second.id);
    expect((await b.reload(second)).status).toBe('pending');
    // (It says nothing yet that it is not the first one any more.)
    await verdict(s);
    expect(await sendingStopped(db, first.id)).toBe('its money never arrived');
    expect(await look(as('withdrawals'), s, first.id)).toBe(0);

    // It was RECONCILE_RPC_URL that was wrong.
    for (const rpc of [honest, s.liar]) rpc.events.push(made);
    honest.spent.add(second.nonce);
    honest.balance = right;
    const which = { eventId: made.id, direction: 'out', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    await readAgain(s, made.ledger - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect((await b.reload(second)).status).toBe('confirmed');
    // They brought 200, have 100 of that and what they bought for 100, and owe it.
    expect(await owedBy(db, first.accountId)).toBe(100n);
    expect((await listLosses(db, b.tenant.id)).map((l) => l.payouts)).toEqual([[first.id]]);
  });

  it('hold it in the order in which they are least likely to be made', async () => {
    const asked = ['waiting', 'signed', 'waiting', 'signed', 'signed', 'signed'] as const;
    const o = await owing(100n, [...asked]);
    const { s, b, payouts } = o;
    const order = async () => {
      const { rows } = await owner.query<{ payout: string }>(
        `SELECT payout FROM payouts_held_back($1)`,
        [payouts[0]!.accountId],
      );
      return rows.map((r) => payouts.findIndex((w) => w.id === r.payout));
    };
    expect(await order()).toEqual([2]);
    // The last one is made, and somebody says that it was not, as does RECONCILE_RPC_URL.
    await paid(s, payouts[5]!);
    const made = s.honest.events.at(-1)!;
    const balance = s.honest.balance;
    s.honest.events.pop();
    s.honest.spent.delete(payouts[5]!.nonce);
    s.honest.balance = () => balance() + 100n;
    expect(await undo(s, made)).toMatchObject({ reopened: payouts[5]!.id });
    // What was signed in vain comes after what never was, and what somebody has said after that.
    await follows(s, 130);
    await verdict(s);
    const over: [number, Unspent][] = [
      [1, { ledger: b.ledger }],
      [3, { declaredBy: 'cli:ops', despite: [] }],
      [5, { ledger: b.ledger }],
    ];
    for (const [i, unspent] of over) {
      const attempt = (await liveAttempt(db, payouts[i]!.id))!;
      const closed = await db.tx((tx) => closeDeadAttempt(tx, payouts[i]!, attempt, unspent));
      expect(closed).toBe(true);
    }
    const { rows } = await owner.query<{ id: string }>(
      `SELECT w.id FROM withdrawals w WHERE w.account_id = $1 AND w.status IN ('pending','submitted')`,
      [payouts[0]!.accountId],
    );
    expect(rows).toHaveLength(6);
    const held: number[] = [];
    // One after the other is cancelled, or made, and the next one holds it.
    for (;;) {
      const [next] = await order();
      if (next === undefined) break;
      held.push(next);
      await owner.query('UPDATE withdrawals SET unfunded = 0 WHERE id = $1', [payouts[next]!.id]);
    }
    expect(held).toEqual([2, 0, 1, 5, 3, 4]);
    await owner.query('UPDATE withdrawals SET unfunded = amount + fee WHERE account_id = $1', [
      payouts[0]!.accountId,
    ]);
    expect(await order()).toEqual([2]);
    s.honest.balance = balance;
  });

  it('do not hold up others, however many there are', async () => {
    const s = await scene();
    const { b, thief, victim } = s;
    const n = 150;
    const lies = Array.from({ length: n }, () =>
      b.event({ amount: 10n, toMuxedId: thief.muxedId }),
    );
    s.liar.events.push(...lies);
    passes(s, b.ledger);
    await waited(s, '1 hour');
    await s.ingest.pollOnce();
    const asked: Withdrawal[] = [];
    for (let i = 0; i < n; i++) asked.push(await b.withdraw(thief, 10n));
    isHonestAgain(s);
    for (const lie of lies) await undo(s, lie);
    expect(await b.resume({ despiteShortfall: true })).toBe(true);
    const w = await b.withdraw(victim, 5n);
    await db.query('UPDATE withdrawals SET next_attempt_at = now(), lease_until = NULL');
    const started = Date.now();
    const leased = await leaseWithdrawals(as('withdrawals'), { limit: 200, leaseSeconds: 60 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(leased.map((l) => l.id)).toContain(w.id);
    const [loss] = await listLosses(db, b.tenant.id);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(loss!.payouts).toHaveLength(n);
    expect(loss!.payouts[0]).toBe(asked.at(-1)!.id);
  });
});

describe('what was lost', () => {
  it('is settled by name, by whoever owes it and by others', async () => {
    const s = await scene();
    const { b, victim, thief } = s;
    const friend = await b.customer();
    const theft = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 50n,
      spentNonces: [],
    });
    happens(s, theft);
    await s.ingest.pollOnce();
    const one = await claimed(s, b.event({ amount: 100n, toMuxedId: victim.muxedId }));
    const two = await claimed(s, b.event({ amount: 200n, toMuxedId: thief.muxedId }));
    await move(s, victim, friend, 1_100n);
    await move(s, thief, friend, 200n);
    for (const lie of [one, two]) await undo(s, lie);
    isHonestAgain(s);
    await readAgain(s, one.ledger - 1);
    happens(s, b.event({ amount: 500n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const losses = async () =>
      (await listLosses(db, b.tenant.id)).map((l) => [l.short, l.owed] as const);
    expect(await losses()).toEqual([
      [50n, 0n],
      [100n, 100n],
      [200n, 200n],
    ]);
    // Others make up for what is missing. That is no payment by whoever spent it.
    await charge(s, friend.id, 'suspense', 150n, two.id);
    expect(await losses()).toEqual([
      [50n, 0n],
      [100n, 100n],
      [50n, 200n],
    ]);
    await expect(charge(s, friend.id, 'suspense', 51n, two.id)).rejects.toThrow('no more than 50');
    await expect(charge(s, thief.id, 'suspense', 201n, two.id)).rejects.toThrow('no more than 200');
    await charge(s, thief.id, 'suspense', 180n, two.id);
    expect(await losses()).toEqual([
      [50n, 0n],
      [100n, 100n],
      [0n, 20n],
    ]);
    // (Of what they have paid, whoever has borne it can have what is not missing any more.)
    await charge(s, 'suspense', friend.id, 130n);
    await expect(charge(s, 'suspense', friend.id, 1n)).rejects.toMatchObject({
      code: 'insufficient_funds',
    });
    // Whoever owes something is asked what they pay for, also if it is not missing.
    await charge(s, friend.id, 'suspense', 100n, one.id);
    await charge(s, friend.id, 'suspense', 50n, theft.id);
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    await expect(charge(s, thief.id, 'suspense', 20n)).rejects.toThrow('say which event');
    await charge(s, friend.id, 'suspense', 1n);
    await charge(s, thief.id, 'suspense', 20n, two.id);
    expect(await losses()).toEqual([[0n, 100n]]);
  });

  it('is of one asset, and settled in that', async () => {
    const s = await scene();
    const { b, victim, honest, liar } = s;
    const token = contractId();
    const euros = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: token,
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 500n,
        openingLedger: b.ledger,
      }),
    );
    for (const rpc of [honest, liar]) rpc.filters = true;
    const theft = { from: b.tenant.account, to: accountAddress(), amount: 30n, spentNonces: [] };
    const [first, second] = [{ ...b.event(theft), token }, b.event(theft)];
    for (const rpc of [honest, liar]) rpc.events.push(first);
    happens(s, second);
    await s.ingest.pollOnce();
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.asset, l.short])).toEqual([
      ['EURC', 30n],
      ['USDC', 30n],
    ]);
    expect(await charge(s, victim.id, 'suspense', 30n, second.id)).toMatchObject({
      settled: [{ eventId: second.id, amount: 30n }],
    });
    await expect(charge(s, victim.id, 'suspense', 1n, first.id)).rejects.toThrow(
      'nothing is missing',
    );
    // What is missing of another asset is another matter.
    await charge(s, victim.id, 'suspense', 70n);
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ asset: 'EURC', short: 30n }]);
    void euros;
  });

  it('is settled once by a key, and by that for what was said', async () => {
    const s = await scene();
    const { b, victim } = s;
    const theft = { from: b.tenant.account, to: accountAddress(), amount: 30n, spentNonces: [] };
    const [first, second] = [b.event(theft), b.event(theft)];
    happens(s, first, second);
    await s.ingest.pollOnce();
    const bear = (about?: string) =>
      db.tx((tx) =>
        adjust(tx, b.tenant.id, {
          asset: 'USDC',
          from: victim.id,
          to: 'suspense',
          amount: 30n,
          reason: 'x',
          actor: 'x',
          key: 'INC-51',
          ...(about && { for: about }),
        }),
      );
    const settled = [{ eventId: first.id, amount: 30n }];
    expect(await bear(first.id)).toMatchObject({ repeated: false, settled });
    expect(await bear(first.id)).toMatchObject({ repeated: true, settled });
    await expect(bear(second.id)).rejects.toThrow('used for something else');
    await expect(bear()).rejects.toThrow('used for something else');
    expect(await balanceOf(s, victim)).toBe(970n);
  });

  it('is settled of the asset that was said, whatever others are called', async () => {
    const s = await scene();
    const { b, victim } = s;
    const other = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'USDC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 100n,
        openingLedger: b.ledger,
      }),
    );
    const give = (asset: string, from: string, to: string, key: string) =>
      db.tx((tx) =>
        adjust(tx, b.tenant.id, {
          ...{ asset, from, to, amount: 10n, reason: 'x', actor: 'x', key },
        }),
      );
    await give(other.id, 'suspense', victim.id, 'INC-52');
    expect(await give(b.asset.id, victim.id, 'fees', 'INC-53')).toMatchObject({ repeated: false });
    expect(await give(b.asset.id, victim.id, 'fees', 'INC-53')).toMatchObject({ repeated: true });
    await expect(give(other.id, victim.id, 'fees', 'INC-53')).rejects.toThrow('something else');
    // (What was asked for before that was said is taken for what it says.)
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE audit_log DISABLE TRIGGER USER');
      await tx.query(
        `UPDATE audit_log SET detail = detail - 'asset_contract'
          WHERE tenant_id = $1 AND action = 'ledger.adjusted'`,
        [b.tenant.id],
      );
      await tx.query('ALTER TABLE audit_log ENABLE TRIGGER USER');
    });
    expect(await give(b.asset.id, victim.id, 'fees', 'INC-53')).toMatchObject({ repeated: true });
  });

  it('is a fee that was given away, and that was none', async () => {
    const s = await scene();
    const { b, victim } = s;
    const friend = await b.customer();
    const w = await b.withdraw(victim, 40n, { fee: 7n });
    const lie = await claimed(s, b.payoutEvent(w, w.nonce));
    await as('api').tx((tx) =>
      transfer(tx, b.tenant.id, {
        from: 'fees',
        to: friend.id,
        asset: b.asset.id,
        amount: 7n,
      }),
    );
    expect(await undo(s, lie)).toMatchObject({ suspense: -7n, reopened: w.id });
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.what, l.customerId, l.short])).toEqual(
      [['fee undone', null, 7n]],
    );
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 7n }]);
    expect(await charge(s, friend.id, 'suspense', 7n, lie.id)).toMatchObject({ repaid: 7n });
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    expect(await suspenseOf(s)).toBe(0n);
  });

  it('is not what was nobody’s, and never came', async () => {
    const s = await scene();
    const { b } = s;
    const stray = await claimed(s, b.event({ amount: 60n }));
    expect(await undo(s, stray)).toMatchObject({ suspense: -60n });
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    expect(await suspenseOf(s)).toBe(0n);
  });

  it('includes fees that are below nothing, from when that was possible', async () => {
    const s = await scene();
    const { b, victim } = s;
    await db.tx((tx) =>
      accountId(tx, { tenantId: b.tenant.id, assetId: b.asset.id, kind: 'fees' }),
    );
    const { fees, of } = await accountsOf(s);
    await owner.query('ALTER TABLE ledger_accounts DISABLE TRIGGER ledger_account_guard');
    await db.tx(async (tx) => {
      const txn = { reason: 'adjust', type: 'adjustment', id: randomUUID() };
      await insertLegs(tx, b, [
        { ...txn, account: fees!, amount: -30n },
        { ...txn, account: of(victim), amount: 30n },
      ]);
      await audit(tx, b.tenant.id, {
        actor: 'cli:ops',
        action: 'ledger.adjusted',
        target: txn.id,
        detail: {},
      });
    });
    await owner.query('ALTER TABLE ledger_accounts ENABLE TRIGGER ledger_account_guard');
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 30n }]);
    await charge(s, victim.id, 'fees', 30n);
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
  });

  it('includes what an opening balance was too high by', async () => {
    const b = await Books.create(db, { openingBalance: 500n });
    const c = await b.customer();
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: 'suspense',
        to: c.id,
        amount: 500n,
        reason: 'x',
        actor: 'x',
      }),
    );
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    // The RPC had it wrong when the asset was listed.
    await db.tx((tx) =>
      correctOpening(tx, b.asset, {
        onChain: 420n,
        ledgerSeq: b.ledger,
        reason: 'x',
        actor: 'cli:ops',
      }),
    );
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 80n }]);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: c.id,
        to: 'suspense',
        amount: 80n,
        reason: 'x',
        actor: 'x',
      }),
    );
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
  });
});
