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
  voidEvent,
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
