import { randomInt } from 'node:crypto';
import {
  type Attempt,
  assignSuspense,
  beginAttempt,
  bookEvent,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  customerBalances,
  type Database,
  failWithdrawal,
  getWithdrawal,
  LedgerError,
  ledgerTotalAt,
  listSuspense,
  liveAttempt,
  type PoolEvent,
  recordReconciliation,
  requestWithdrawal,
  transfer,
  type Withdrawal,
} from '@muxledger/core';
import { randomNonce } from '@muxledger/stellar';
import fc from 'fast-check';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase } from '../helpers/db.js';
import { accountAddress, Books } from '../helpers/fixtures.js';

/**
 * Model-based test: a tiny model of the chain runs next to the real books, random
 * things happen to both, and they must never disagree.
 *
 * The chain model knows the pool's balance after every ledger and which signed
 * authorizations can still land. It decides what happens on-chain without asking the
 * books, exactly like the real chain: a signature that is out can land at any time
 * until it expires, whatever MuxLedger believes about it.
 */

let db: Database;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ db, drop } = await createDatabase(inject('databaseUrl')));
});
afterAll(() => drop());

type Step =
  | { kind: 'deposit'; who: number; amount: bigint }
  | { kind: 'stray'; amount: bigint; id: bigint | null }
  | { kind: 'transfer'; from: number; to: number; amount: bigint }
  | { kind: 'withdraw'; who: number; amount: bigint; fee: bigint }
  | { kind: 'sign'; which: number; ttl: number }
  | { kind: 'land'; which: number }
  | { kind: 'clawback'; amount: bigint }
  | { kind: 'ingest'; upTo: number; crashAfter: number | null; lose: number | null }
  | { kind: 'redeliver'; count: number }
  | { kind: 'reconcile' }
  | { kind: 'sweep' }
  | { kind: 'fail'; which: number }
  | { kind: 'assign'; who: number };

const who = fc.nat(2);
const amount = fc.bigInt({ min: 1n, max: 120n });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('deposit' as const), who, amount }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('stray' as const),
      amount,
      id: fc.constantFrom(null, 0n, 999n),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant('transfer' as const), from: who, to: who, amount }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('withdraw' as const),
      who,
      amount,
      fee: fc.constantFrom(0n, 1n, 3n),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('sign' as const),
      which: fc.nat(9),
      ttl: fc.integer({ min: 1, max: 6 }),
    }),
  },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('land' as const), which: fc.nat(9) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('clawback' as const), amount }) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('ingest' as const),
      upTo: fc.nat(5),
      crashAfter: fc.option(fc.nat(2), { freq: 4 }),
      lose: fc.option(fc.nat(2), { freq: 2 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('redeliver' as const), count: fc.nat(4) }),
  },
  { weight: 3, arbitrary: fc.constant({ kind: 'reconcile' as const }) },
  { weight: 4, arbitrary: fc.constant({ kind: 'sweep' as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('fail' as const), which: fc.nat(9) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('assign' as const), who }) },
);

class World {
  /** Pool balance after each ledger. */
  readonly balanceAt = new Map<number, bigint>();
  balance = 0n;
  readonly events: PoolEvent[] = [];
  /** Signed authorizations the chain would still accept. */
  readonly signed: { withdrawal: Withdrawal; attempt: Attempt }[] = [];
  readonly paid = new Map<string, number>();
  /** Payouts that happened, but that the RPC never told the books about. */
  readonly lost: PoolEvent[] = [];
  ingested: number;

  constructor(
    readonly books: Books,
    readonly customers: Customer[],
    /** Whether the RPC sometimes leaves a payout out of its answer. */
    readonly lossy: boolean,
  ) {
    this.ingested = books.ledger;
    this.balanceAt.set(books.ledger, 0n);
  }

  emit(overrides: Partial<PoolEvent> & { amount: bigint }): void {
    const event = this.books.event(overrides);
    this.events.push(event);
    this.balance += event.to === this.books.tenant.account ? event.amount : -event.amount;
    this.balanceAt.set(event.ledger, this.balance);
  }

  /** What the pool holds at the ledger the books have reached. */
  onChain(): bigint {
    let balance = 0n;
    for (const [ledger, value] of this.balanceAt) if (ledger <= this.ingested) balance = value;
    return balance;
  }

  async openWithdrawals(): Promise<Withdrawal[]> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM withdrawals WHERE tenant_id = $1 AND status IN ('pending','submitted')
        ORDER BY id`,
      [this.books.tenant.id],
    );
    return Promise.all(rows.map((r) => getWithdrawal(db, this.books.tenant.id, r.id)));
  }
}

/** Business refusals are fine; anything else is a bug. */
async function maybe(run: Promise<unknown>): Promise<void> {
  await run.catch((error) => {
    if (!(error instanceof LedgerError)) throw error;
  });
}

const pick = <T>(list: T[], n: number): T | undefined =>
  list.length > 0 ? list[n % list.length] : undefined;

async function apply(w: World, s: Step): Promise<void> {
  const { books, customers } = w;
  const tenantId = books.tenant.id;
  switch (s.kind) {
    case 'deposit':
      return w.emit({ amount: s.amount, toMuxedId: customers[s.who]!.muxedId });
    case 'stray':
      return w.emit({ amount: s.amount, toMuxedId: s.id });
    case 'clawback':
      if (w.balance < s.amount) return;
      return w.emit({
        type: 'clawback',
        from: books.tenant.account,
        to: null,
        amount: s.amount,
        authNonces: [],
      });
    case 'transfer':
      return maybe(
        db.tx((tx) =>
          transfer(tx, tenantId, {
            from: customers[s.from]!.id,
            to: customers[s.to]!.id,
            asset: books.asset.id,
            amount: s.amount,
          }),
        ),
      );
    case 'withdraw':
      return maybe(
        db.tx((tx) =>
          requestWithdrawal(tx, tenantId, {
            customerId: customers[s.who]!.id,
            asset: books.asset.id,
            amount: s.amount,
            fee: s.fee,
            destination: accountAddress(),
            idempotencyKey: `k${randomInt(2 ** 40)}`,
          }),
        ),
      );
    case 'sign': {
      const withdrawal = pick(
        (await w.openWithdrawals()).filter((x) => x.status === 'pending'),
        s.which,
      );
      if (!withdrawal) return;
      const attempt = await db.tx((tx) =>
        beginAttempt(tx, {
          withdrawal,
          nonce: randomNonce(),
          expirationLedger: books.ledger + s.ttl,
          func: 'f',
          auth: 'a',
        }),
      );
      if (attempt) w.signed.push({ withdrawal, attempt });
      return;
    }
    case 'land': {
      // The chain does not ask the books. It checks the nonce, the expiry and the balance.
      const usable = w.signed.filter(
        (x) =>
          x.attempt.expirationLedger > books.ledger &&
          x.withdrawal.amount <= w.balance &&
          !w.events.some((e) => e.authNonces?.includes(x.attempt.nonce)),
      );
      const landed = pick(usable, s.which);
      if (!landed) return;
      w.paid.set(landed.withdrawal.id, (w.paid.get(landed.withdrawal.id) ?? 0) + 1);
      return w.emit({
        from: books.tenant.account,
        to: landed.withdrawal.destinationBase,
        amount: landed.withdrawal.amount,
        authNonces: [landed.attempt.nonce],
      });
    }
    case 'ingest': {
      const through = Math.min(books.ledger, w.ingested + 1 + s.upTo);
      let batch = w.events.filter((e) => e.ledger > w.ingested && e.ledger <= through);
      if (s.crashAfter !== null) {
        // The process dies part-way: its transaction must leave no trace.
        await db
          .tx(async (tx) => {
            for (const e of batch.slice(0, s.crashAfter!)) {
              await bookEvent(tx, books.tenant, books.asset, e);
            }
            throw new Error('crash');
          })
          .catch((e: Error) => expect(e.message).toBe('crash'));
        return;
      }
      if (w.lossy && s.lose !== null) {
        const lost = pick(
          batch.filter((e) => e.authNonces?.length),
          s.lose,
        );
        if (lost) {
          w.lost.push(lost);
          batch = batch.filter((e) => e !== lost);
        }
      }
      await books.ingest(batch, through);
      w.ingested = through;
      return;
    }
    case 'reconcile':
      await recordReconciliation(db, books.asset, {
        ledgerSeq: w.ingested,
        onChain: w.onChain(),
      });
      return;
    case 'redeliver':
      for (const e of w.events
        .filter((x) => x.ledger <= w.ingested && !w.lost.includes(x))
        .slice(-s.count - 1)) {
        expect(new Set(await books.book(e))).toEqual(new Set(['duplicate']));
      }
      return;
    case 'sweep':
      for (const withdrawal of await w.openWithdrawals()) {
        const attempt = await liveAttempt(db, withdrawal.id);
        if (attempt) await db.tx((tx) => closeDeadAttempt(tx, withdrawal, attempt));
      }
      return;
    case 'fail': {
      const withdrawal = pick(await w.openWithdrawals(), s.which);
      if (withdrawal) {
        await db.tx((tx) => failWithdrawal(tx, withdrawal.id, { code: 'x', message: 'x' }));
      }
      return;
    }
    case 'assign': {
      const [item] = await listSuspense(db, tenantId, { limit: 1, status: 'open' });
      if (!item) return;
      return maybe(
        db.tx((tx) =>
          assignSuspense(tx, tenantId, {
            id: item.id,
            customerId: customers[s.who]!.id,
            actor: 'model',
          }),
        ),
      );
    }
  }
}

async function checkAgainstChain(w: World): Promise<void> {
  const { tenant, asset } = w.books;
  // The books, evaluated at the ingested ledger, equal the chain at that ledger.
  expect(await ledgerTotalAt(db, tenant.id, asset.id, w.ingested)).toBe(w.onChain());

  for (const customer of w.customers) {
    const [balance] = await customerBalances(db, tenant.id, customer.id);
    if (balance) expect(balance.available).toBeGreaterThanOrEqual(0n);
  }
}

async function run(steps: Step[], lossy: boolean): Promise<World> {
  const books = await Books.create(db);
  await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [books.tenant.id]);
  const customers = [await books.customer(), await books.customer(), await books.customer()];
  const w = new World(books, customers, lossy);
  for (const s of steps) {
    await apply(w, s);
    if (w.lost.length === 0) await checkAgainstChain(w);
  }

  // Let every signature expire, catch up completely, and give up on what did not land.
  books.ledger += 10;
  w.balanceAt.set(books.ledger, w.balance);
  await books.ingest(
    w.events.filter((e) => e.ledger > w.ingested),
    books.ledger,
  );
  w.ingested = books.ledger;
  for (const kind of ['reconcile', 'sweep'] as const) await apply(w, { kind });
  for (let which = 0; which < 10; which++) await apply(w, { kind: 'fail', which });
  return w;
}

async function checkPayouts(w: World): Promise<void> {
  const { tenant } = w.books;
  expect(await checkInvariants(db, tenant.id)).toEqual([]);
  for (const [id, times] of w.paid) {
    expect(times).toBe(1);
    expect((await getWithdrawal(db, tenant.id, id)).status).toBe('confirmed');
  }
  const { rows } = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM withdrawals WHERE tenant_id = $1 AND status = 'confirmed'`,
    [tenant.id],
  );
  expect(Number(rows[0]!.n)).toBe(w.paid.size);
}

const numRuns = Number(process.env['MODEL_RUNS'] ?? 60);
const steps = fc.array(step, { minLength: 20, maxLength: 70 });

it('random histories always reconcile, and nothing is ever paid twice', async () => {
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      const w = await run(history, false);
      await checkAgainstChain(w);
      await checkPayouts(w);
      expect((await w.openWithdrawals()).length).toBe(0);
    }),
    { numRuns },
  );
}, 600_000);

it('nothing is paid twice, or refunded after it was paid, even by an RPC that loses payouts', async () => {
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      const w = await run(history, true);
      for (const [id, times] of w.paid) {
        expect(times).toBe(1);
        expect((await getWithdrawal(db, w.books.tenant.id, id)).status).not.toBe('failed');
      }

      // Reading the lost ledgers again, from an RPC that has them, repairs the books.
      for (const event of w.lost) await w.books.book(event);
      await checkAgainstChain(w);
      for (const kind of ['reconcile', 'sweep'] as const) await apply(w, { kind });
      for (let which = 0; which < 10; which++) await apply(w, { kind: 'fail', which });
      await checkPayouts(w);
    }),
    { numRuns },
  );
}, 600_000);
