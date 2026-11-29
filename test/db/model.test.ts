import { randomInt } from 'node:crypto';
import {
  type Attempt,
  assignSuspense,
  beginAttempt,
  bookEvent,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  compareAgain,
  comparedThrough,
  compareEvents,
  customerBalances,
  type Database,
  FAR_BEHIND,
  failWithdrawal,
  getWithdrawal,
  LedgerError,
  latestReconciliations,
  ledgerTotalAt,
  listSuspense,
  liveAttempt,
  MAX_APART,
  movements,
  type PoolEvent,
  recordReconciliation,
  requestWithdrawal,
  transfer,
  type Withdrawal,
} from '@muxledger/core';
import { encodeMuxedContract, parseAddress } from '@muxledger/stellar';
import { rememberedUntil } from '@muxledger/withdrawals';
import fc from 'fast-check';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase } from '../helpers/db.js';
import { accountAddress, Books, contractId } from '../helpers/fixtures.js';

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
  | { kind: 'withdraw'; who: number; amount: bigint; fee: bigint; to: number }
  | { kind: 'sign'; which: number; ttl: number }
  | { kind: 'land'; which: number; batch: number }
  | { kind: 'clawback'; amount: bigint }
  | {
      kind: 'ingest';
      upTo: number;
      crashAfter: number | null;
      /** Leave out a payout, and perhaps a deposit that hides its absence. */
      lose: { which: number; compensate: boolean } | null;
      invent: { who: number; amount: bigint } | null;
      /** Say that a deposit was for somebody else. */
      swap: { which: number; who: number } | null;
    }
  | { kind: 'redeliver'; count: number }
  | { kind: 'reconcile' }
  | { kind: 'sweep' }
  /** Everything happens at once, around the last ledger in which a signature is valid. */
  | { kind: 'deadline'; which: number; offset: -1 | 0 | 1; giveUp: boolean }
  | { kind: 'fail'; which: number }
  | { kind: 'assign'; who: number; again: boolean };

/** Ledgers that a signature in these histories is valid for, at most. */
const MAX_TTL = 14;
/** Ledgers for which the chain remembers a nonce. Longer than a signature is valid. */
const NONCE_MEMORY = 20;
const who = fc.nat(2);
const which = fc.nat(9);
const large = fc.bigInt({ min: 40n, max: 400n });
const small = fc.bigInt({ min: 1n, max: 60n });
/** Null most of the time. (`fc.option` takes the probability of null, not of the value.) */
const rarely = <T>(percent: number, arbitrary: fc.Arbitrary<T>): fc.Arbitrary<T | null> =>
  fc.oneof(
    { weight: 100 - percent, arbitrary: fc.constant(null) },
    { weight: percent, arbitrary: arbitrary as fc.Arbitrary<T | null> },
  );
const kind = <K extends Step['kind']>(k: K) => fc.constant(k);

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: kind('deposit'), who, amount: large }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: kind('stray'),
      amount: small,
      id: fc.constantFrom(null, 0n, 999n),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: kind('transfer'), from: who, to: who, amount: small }),
  },
  {
    weight: 7,
    // Few destinations and few amounts: payouts must not be taken for one another.
    arbitrary: fc.record({
      kind: kind('withdraw'),
      who,
      amount: fc.constantFrom(5n, 10n, 10n, 25n),
      fee: fc.constantFrom(0n, 1n, 3n),
      to: fc.nat(3),
    }),
  },
  {
    weight: 9,
    arbitrary: fc.record({ kind: kind('sign'), which, ttl: fc.integer({ min: 1, max: MAX_TTL }) }),
  },
  { weight: 9, arbitrary: fc.record({ kind: kind('land'), which, batch: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ kind: kind('clawback'), amount: small }) },
  {
    weight: 10,
    arbitrary: fc.record({
      kind: kind('ingest'),
      upTo: fc.nat(8),
      crashAfter: rarely(15, fc.nat(2)),
      lose: rarely(45, fc.record({ which: fc.nat(2), compensate: fc.boolean() })),
      invent: rarely(7, fc.record({ who, amount: large })),
      swap: rarely(30, fc.record({ which: fc.nat(2), who })),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: kind('redeliver'), count: fc.nat(4) }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'reconcile' as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'sweep' as const }) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: kind('deadline'),
      which,
      offset: fc.constantFrom(-1 as const, 0 as const, 1 as const),
      giveUp: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: kind('fail'), which }) },
  { weight: 2, arbitrary: fc.record({ kind: kind('assign'), who, again: fc.boolean() }) },
);

class World {
  /** Pool balance after each ledger. */
  readonly balanceAt = new Map<number, bigint>();
  balance = 0n;
  readonly events: PoolEvent[] = [];
  /** Signed authorizations the chain would still accept. */
  readonly signed: { withdrawal: Withdrawal; attempt: Attempt }[] = [];
  readonly paid = new Map<string, number>();
  readonly landedAt = new Map<bigint, number>();
  /** Events that happened, but that the RPC never told the books about. */
  readonly lost: PoolEvent[] = [];
  /** Deposits that the RPC told the books about, but that never happened, or not like that. */
  readonly invented: PoolEvent[] = [];
  /** What it told, where that is not what happened. */
  readonly told = new Map<PoolEvent, PoolEvent>();
  /**
   * Whether events are compared with those of another RPC, which is honest. Otherwise what is
   * wrong with one is wrong with both, and the other defences are on their own. (Balances are
   * always the right ones.)
   */
  secondLook = false;
  /** Where payouts go: an account, and one exchange under two IDs and none. */
  readonly destinations: string[];
  ingested: number;

  constructor(
    readonly books: Books,
    readonly customers: Customer[],
    /** What is wrong with the RPC: it leaves out payouts, or makes up deposits, or swaps them. */
    readonly rpc: 'honest' | 'loses' | 'invents' | 'swaps',
  ) {
    this.ingested = books.ledger;
    this.balanceAt.set(books.ledger, 0n);
    const exchange = contractId();
    this.destinations = [
      accountAddress(),
      exchange,
      encodeMuxedContract(exchange, 1n),
      encodeMuxedContract(exchange, 2n),
    ];
  }

  /** The chain spends a nonce once, and forgets that after a while. */
  spent(nonce: bigint): boolean {
    const at = this.landedAt.get(nonce);
    return at !== undefined && this.books.ledger < at + NONCE_MEMORY;
  }

  /** One transaction that lands several signed payouts, as anyone may compose. */
  land(payouts: { withdrawal: Withdrawal; attempt: Attempt }[]): void {
    let first: PoolEvent | undefined;
    for (const [i, { withdrawal, attempt }] of payouts.entries()) {
      const tip = this.books.ledger;
      this.emit({
        from: this.books.tenant.account,
        to: withdrawal.destinationBase,
        toMuxedId: parseAddress(withdrawal.destination).muxedId,
        amount: withdrawal.amount,
        // All that the transaction spent, as the metadata says it.
        spentNonces: payouts.map((p) => p.attempt.nonce),
        ...(first && { ledger: first.ledger, txHash: first.txHash, eventIndex: i }),
      });
      if (first) this.books.ledger = tip;
      first ??= this.events.at(-1)!;
      this.landedAt.set(attempt.nonce, this.books.ledger);
      this.paid.set(withdrawal.id, (this.paid.get(withdrawal.id) ?? 0) + 1);
    }
  }

  /** What the reconciler finds. */
  look(): PoolEvent[] {
    if (this.secondLook || this.rpc === 'honest') return this.events;
    return [
      ...this.events.filter((e) => !this.lost.includes(e)).map((e) => this.told.get(e) ?? e),
      ...(this.rpc === 'invents' ? this.invented : []),
    ];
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
        spentNonces: [],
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
            destination: w.destinations[s.to]!,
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
      // As the worker does: ask for a proof if there is none.
      if (!(await books.backed(withdrawal))) await apply(w, { kind: 'reconcile' });
      const attempt = await db.tx((tx) =>
        beginAttempt(tx, {
          withdrawal,
          tip: books.ledger,
          signedLedger: books.ledger,
          expirationLedger: books.ledger + s.ttl,
          func: 'f',
          auth: 'a',
        }),
      );
      if (attempt) {
        // Nothing that was requested after a deposit was made up, or given to somebody else, may
        // ever be signed.
        for (const e of w.invented) {
          expect(e.ledger).toBeGreaterThan(withdrawal.requestedLedger);
        }
        w.signed.push({ withdrawal, attempt });
      }
      return;
    }
    case 'land': {
      // The chain does not ask the books. It checks the nonce, the expiry and the balance.
      const chosen: typeof w.signed = [];
      let left = w.balance;
      const usable = w.signed.filter(
        (x) => x.attempt.expirationLedger > books.ledger && !w.spent(x.attempt.nonce),
      );
      for (let i = 0; i <= s.batch && usable.length > 0; i++) {
        const [next] = usable.splice((s.which + i) % usable.length, 1);
        if (chosen.some((c) => c.attempt.nonce === next!.attempt.nonce)) continue;
        if (next!.withdrawal.amount > left) continue;
        left -= next!.withdrawal.amount;
        chosen.push(next!);
      }
      return w.land(chosen);
    }
    case 'ingest': {
      const through = Math.min(books.ledger, w.ingested + 1 + s.upTo);
      let batch = w.events.filter(
        (e) => e.ledger > w.ingested && e.ledger <= through && !w.lost.includes(e),
      );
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
      if (w.rpc === 'invents' && s.invent && through > w.ingested) {
        const tip = books.ledger;
        const fake = books.event({
          amount: s.invent.amount,
          toMuxedId: customers[s.invent.who]!.muxedId,
          ledger: through,
        });
        books.ledger = tip;
        w.invented.push(fake);
        batch = [...batch, fake];
      }
      if (w.rpc === 'loses' && s.lose !== null) {
        const lost = pick(
          batch.filter((e) => e.spentNonces?.length),
          s.lose.which,
        );
        if (lost) {
          w.lost.push(lost);
          batch = batch.filter((e) => e !== lost);
          if (s.lose.compensate) {
            // Of the same amount, so that the books equal the chain although both are missing.
            w.emit({ amount: lost.amount, toMuxedId: null });
            w.lost.push(w.events.at(-1)!);
          }
        }
      }
      if (w.rpc === 'swaps' && s.swap !== null) {
        const ids = customers.map((c) => c.muxedId);
        const real = pick(
          batch.filter((e) => e.toMuxedId !== null && ids.includes(e.toMuxedId)),
          s.swap.which,
        );
        const thief = customers[s.swap.who]!;
        if (real && real.toMuxedId !== thief.muxedId) {
          const told = { ...real, toMuxedId: thief.muxedId };
          w.told.set(real, told);
          w.invented.push(told);
          batch = batch.map((e) => (e === real ? told : e));
        }
      }
      await books.ingest(batch, through);
      w.ingested = through;
      return;
    }
    case 'reconcile': {
      const from = await comparedThrough(db, books.asset);
      const differences =
        from < w.ingested
          ? await compareEvents(db, books.asset, {
              from,
              through: w.ingested,
              movements: w
                .look()
                .filter((e) => e.ledger > from && e.ledger <= w.ingested)
                .flatMap((e) => movements(books.tenant.account, e)),
            })
          : [];
      if (typeof differences === 'string') throw new Error(differences);
      await recordReconciliation(db, books.asset, {
        ledgerSeq: w.ingested,
        onChain: w.onChain(),
        differences,
      });
      return;
    }
    case 'redeliver':
      for (const e of w.events
        .filter((x) => x.ledger <= w.ingested && !w.lost.includes(x) && !w.told.has(x))
        .slice(-s.count - 1)) {
        expect(new Set(await books.book(e))).toEqual(new Set(['duplicate']));
      }
      return;
    case 'sweep':
      for (const withdrawal of await w.openWithdrawals()) {
        const attempt = await liveAttempt(db, withdrawal.id);
        // As the worker does: the chain has the last word, and after that nobody has.
        if (!attempt || w.spent(attempt.nonce)) continue;
        if (books.ledger > rememberedUntil(attempt, NONCE_MEMORY)) continue;
        await db.tx((tx) => closeDeadAttempt(tx, withdrawal, attempt, { ledger: books.ledger }));
      }
      return;
    case 'deadline': {
      const live = w.signed.filter(
        (x) => x.attempt.expirationLedger >= books.ledger && !w.spent(x.attempt.nonce),
      );
      const target = pick(live, s.which);
      if (!target) return;
      const tip = target.attempt.expirationLedger + s.offset;
      if (tip > books.ledger) {
        books.ledger = tip;
        w.balanceAt.set(tip, w.balance);
      }
      const rest = { upTo: 10_000, crashAfter: null, lose: null, invent: null, swap: null };
      await apply(w, { kind: 'ingest', ...rest });
      await apply(w, { kind: 'reconcile' });
      await apply(w, { kind: 'sweep' });
      if (s.giveUp) for (let n = 0; n < 4; n++) await apply(w, { kind: 'fail', which: n });
      return;
    }
    case 'fail': {
      const withdrawal = pick(await w.openWithdrawals(), s.which);
      if (withdrawal) {
        await fail(w, withdrawal);
      }
      return;
    }
    case 'assign': {
      const status = s.again ? 'assigned' : 'open';
      const [item] = await listSuspense(db, tenantId, { limit: 1, status });
      if (!item) return;
      const assigned = db.tx((tx) =>
        assignSuspense(tx, tenantId, {
          id: item.id,
          customerId: customers[s.who]!.id,
          actor: 'model',
        }),
      );
      if (s.again) await expect(assigned).rejects.toMatchObject({ code: 'already_assigned' });
      else await maybe(assigned);
      return;
    }
  }
}

async function checkAgainstChain(w: World): Promise<void> {
  const { tenant, asset } = w.books;
  // The books, evaluated at the ingested ledger or any before, equal the chain there.
  expect(await ledgerTotalAt(db, tenant.id, asset.id, w.ingested)).toBe(w.onChain());
  const past = [...w.balanceAt].filter(([ledger]) => ledger <= w.ingested).slice(-4);
  for (const [ledger, balance] of past) {
    expect(await ledgerTotalAt(db, tenant.id, asset.id, ledger)).toBe(balance);
  }

  for (const customer of w.customers) {
    const [balance] = await customerBalances(db, tenant.id, customer.id);
    if (balance) expect(balance.available).toBeGreaterThanOrEqual(0n);
  }
}

/** As the worker does: the chain is asked, and ingestion has to get there. */
async function fail(w: World, { id }: { id: string }): Promise<void> {
  const { nonce } = await getWithdrawal(db, w.books.tenant.id, id);
  if (w.spent(nonce)) return;
  await db.tx((tx) =>
    failWithdrawal(
      tx,
      id,
      { code: 'x', message: 'x' },
      {
        unspentAt: w.books.ledger,
        signatureLedgers: MAX_TTL,
      },
    ),
  );
}

/** Fails whatever can be failed. */
async function giveUp(w: World): Promise<void> {
  for (const { id } of await w.openWithdrawals()) {
    await fail(w, { id });
  }
}

async function run(steps: Step[], rpc: World['rpc'], secondLook = false): Promise<World> {
  const books = await Books.create(db);
  await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [books.tenant.id]);
  const customers = [await books.customer(), await books.customer(), await books.customer()];
  const w = new World(books, customers, rpc);
  w.secondLook = secondLook;
  for (const s of steps) {
    await apply(w, s);
    if (w.lost.length + w.invented.length === 0) await checkAgainstChain(w);
  }

  // Let every signature expire, catch up completely, and give up on what did not land.
  books.ledger += MAX_TTL + 1;
  w.balanceAt.set(books.ledger, w.balance);
  await books.ingest(
    w.events.filter((e) => e.ledger > w.ingested && !w.lost.includes(e)),
    books.ledger,
  );
  w.ingested = books.ledger;
  for (const kind of ['reconcile', 'sweep'] as const) await apply(w, { kind });
  // If it was far behind, then until nothing that was forgotten can be valid.
  for (const end = books.ledger + MAX_TTL + MAX_APART; books.ledger < end; ) {
    books.ledger = Math.min(end, books.ledger + FAR_BEHIND);
    w.balanceAt.set(books.ledger, w.balance);
    await books.ingest([], books.ledger);
    w.ingested = books.ledger;
  }
  await apply(w, { kind: 'reconcile' });
  await giveUp(w);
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
/** Shrinking a failure takes minutes, which is wasted when only its existence matters. */
const parameters = { numRuns, endOnFailure: process.env['MODEL_NO_SHRINK'] === '1' };
const steps = fc.array(step, { minLength: 60, maxLength: 110, size: 'max' });

/** What the histories actually contained. A property that nothing exercises proves nothing. */
class Coverage {
  deposits = 0;
  signed = 0;
  paid = 0;
  expired = 0;
  signedAgain = 0;
  failed = 0;
  lost = 0;
  invented = 0;

  async add(w: World): Promise<void> {
    const { tenant } = w.books;
    const count = async (sql: string) =>
      Number(
        (await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${sql}`, [tenant.id])).rows[0]!.n,
      );
    this.deposits += w.events.filter((e) => e.to === tenant.account).length;
    this.signed += w.signed.length;
    this.paid += w.paid.size;
    this.lost += w.lost.length;
    this.invented += w.invented.length;
    this.expired += await count(`withdrawal_attempts WHERE tenant_id = $1 AND state = 'dead'`);
    this.signedAgain += await count(
      `(SELECT 1 FROM withdrawal_attempts WHERE tenant_id = $1
         GROUP BY withdrawal_id HAVING count(*) > 1) again`,
    );
    this.failed += await count(`withdrawals WHERE tenant_id = $1 AND status = 'failed'`);
  }

  expectPerRun(least: Partial<Record<keyof Coverage, number>>): void {
    const seen = Object.fromEntries(
      Object.keys(least).map((k) => [k, (this[k as keyof Coverage] as number) / numRuns]),
    );
    for (const [k, n] of Object.entries(least)) {
      expect(seen[k], `coverage per history: ${JSON.stringify(seen)}`).toBeGreaterThanOrEqual(
        n as number,
      );
    }
  }
}

it('random histories always reconcile, and nothing is ever paid twice', async () => {
  const coverage = new Coverage();
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      const w = await run(history, 'honest');
      await checkAgainstChain(w);
      await checkPayouts(w);
      // What is left open had no chance to be judged in time. It is for a human.
      for (const x of await w.openWithdrawals()) {
        const attempt = await liveAttempt(db, x.id);
        expect(w.books.ledger).toBeGreaterThan(rememberedUntil(attempt!, NONCE_MEMORY));
      }
      await coverage.add(w);
    }),
    parameters,
  );
  coverage.expectPerRun({
    deposits: 3,
    signed: 3,
    paid: 1.5,
    expired: 1,
    signedAgain: 0.1,
    failed: 0.5,
  });
}, 900_000);

it('nothing is paid twice, or refunded after it was paid, even by an RPC that loses payouts', async () => {
  const coverage = new Coverage();
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      const w = await run(history, 'loses');
      for (const [id, times] of w.paid) {
        expect(times).toBe(1);
        expect((await getWithdrawal(db, w.books.tenant.id, id)).status).not.toBe('failed');
      }

      // Reading the lost ledgers again, from an RPC that has them, repairs the books.
      const before = Math.min(...w.lost.map((e) => e.ledger)) - 1;
      if (w.lost.length > 0) {
        await db.tx((tx) => compareAgain(tx, w.books.tenant.id, before));
      }
      for (const event of w.lost) await w.books.book(event);
      w.secondLook = true;
      w.books.ledger += 1;
      w.balanceAt.set(w.books.ledger, w.balance);
      await w.books.ingest([], w.books.ledger);
      w.ingested = w.books.ledger;
      await checkAgainstChain(w);
      for (const kind of ['reconcile', 'sweep'] as const) await apply(w, { kind });
      await giveUp(w);
      await checkPayouts(w);
      await coverage.add(w);
    }),
    parameters,
  );
  coverage.expectPerRun({ signed: 1.5, paid: 1, lost: 0.5 });
}, 900_000);

it('what an RPC left out is noticed, also if the total is right', async () => {
  const coverage = new Coverage();
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      const w = await run(history, 'loses', true);
      const [last] = await latestReconciliations(db, w.books.tenant.id);
      expect(last!.status).toBe(w.lost.length > 0 ? 'mismatch' : 'ok');
      await coverage.add(w);
    }),
    { ...parameters, numRuns: Math.ceil(numRuns / 3) },
  );
  coverage.expectPerRun({ lost: 0.1 });
}, 900_000);

it('a deposit that an RPC gave to somebody else is never paid out', async () => {
  const coverage = new Coverage();
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      // The property itself is checked at every signature, in `apply`.
      const w = await run(history, 'swaps', true);
      const [last] = await latestReconciliations(db, w.books.tenant.id);
      expect(last!.status).toBe(w.invented.length > 0 ? 'mismatch' : 'ok');
      expect(await checkInvariants(db, w.books.tenant.id)).toEqual([]);
      await coverage.add(w);
    }),
    parameters,
  );
  coverage.expectPerRun({ signed: 1, invented: 0.2 });
}, 900_000);

it('money that an RPC made up is never paid out', async () => {
  const coverage = new Coverage();
  await fc.assert(
    fc.asyncProperty(steps, async (history) => {
      // The property itself is checked at every signature, in `apply`.
      const w = await run(history, 'invents');
      await checkPayouts(w);
      await coverage.add(w);
    }),
    parameters,
  );
  coverage.expectPerRun({ signed: 1, paid: 0.7, invented: 0.2 });
}, 900_000);
