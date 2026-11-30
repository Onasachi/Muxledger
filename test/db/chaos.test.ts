/**
 * One RPC lies now and then, and an operator corrects things in any order, rightly or wrongly. The
 * chain forgets after a while which payouts were made. In the end everybody is honest. Whatever
 * happened: `verify` has nothing to say, nothing is paid twice, or paid and given back, the
 * commands that there are lead back to books that equal the chain, and no payout is stuck.
 */
import {
  adjust,
  assignSuspense,
  beginAttempt,
  bookedElsewhere,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  comparedThrough,
  compareEvents,
  type Database,
  declareUnpaid,
  eventsToCome,
  failWithdrawal,
  getBookedEvent,
  getCursor,
  getWithdrawal,
  LedgerError,
  ledgerSink,
  ledgerTotalAt,
  listBookings,
  listLosses,
  listSuspense,
  liveAttempt,
  movements,
  type PoolEvent,
  recordReconciliation,
  reinstateEvent,
  rewindCursor,
  setCustomerStatus,
  spentElsewhere,
  transfer,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { RpcEventSource } from '@muxledger/stellar';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books } from '../helpers/fixtures.js';
import { waited } from '../helpers/two-rpcs.js';

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

const open = async () => {
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
};
beforeAll(open);
afterAll(() => drop());

const RUNS = Number(process.env['CHAOS_RUNS'] ?? 12);
const STEPS = Number(process.env['CHAOS_STEPS'] ?? 60);
const SEED = Number(process.env['CHAOS_SEED'] ?? 1);
/** Ledgers for which a signature is valid. */
const TTL = 10;
/** Ledgers for which the chain knows that a nonce was spent. */
const REMEMBERED = 130;

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

class Chaos {
  readonly log: string[] = [];
  readonly truth: PoolEvent[] = [];
  /** Whatever was signed, and the last ledger in which that can land. */
  readonly signed: { w: Withdrawal; until: number }[] = [];
  readonly rpc: FakeRpc;
  readonly ingest: Ingestor;
  onChain = 0n;

  private constructor(
    readonly b: Books,
    readonly customers: Customer[],
    readonly random: () => number,
    readonly seen: Record<string, number>,
  ) {
    this.rpc = FakeRpc.of(b);
    this.ingest = new Ingestor({
      source: new RpcEventSource({ rpc: this.rpc.client }),
      sink: ledgerSink(as('ingestor'), b.tenant.id),
      batchSize: 3,
    });
  }

  static async start(seed: number, seen: Record<string, number>): Promise<Chaos> {
    const b = await Books.create(db);
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const customers = [await b.customer(), await b.customer(), await b.customer()];
    const chaos = new Chaos(b, customers, numbers(seed), seen);
    for (const { muxedId } of customers)
      chaos.happens(b.event({ amount: 200n, toMuxedId: muxedId }));
    return chaos;
  }

  n(max: number): number {
    return Math.floor(this.random() * max);
  }
  pick<T>(list: T[]): T | undefined {
    return list.length > 0 ? list[this.n(list.length)] : undefined;
  }
  count(what: string): void {
    this.seen[what] = (this.seen[what] ?? 0) + 1;
  }

  async maybe<T>(what: string, work: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await work();
      this.count(`${what}: done`);
      return result;
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      this.count(`${what}: refused`);
      return undefined;
    }
  }

  happens(event: PoolEvent): void {
    const { account } = this.b.tenant;
    this.truth.push(event);
    this.rpc.events.push(event);
    this.onChain +=
      (event.to === account ? event.amount : 0n) - (event.from === account ? event.amount : 0n);
  }

  spent(nonce: bigint): boolean {
    return this.truth.some((e) => e.spentNonces?.includes(nonce));
  }

  /** What the chain says about that. */
  remembers(nonce: bigint): boolean {
    const since = this.b.ledger - REMEMBERED;
    return this.truth.some((e) => e.ledger >= since && e.spentNonces?.includes(nonce));
  }

  /** What must not be so at any time. */
  async twice(): Promise<string | null> {
    const { rows } = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM withdrawals WHERE tenant_id = $1',
      [this.b.tenant.id],
    );
    for (const { id, status } of rows) {
      const w = await getWithdrawal(db, this.b.tenant.id, id);
      const made = this.truth.filter(
        (e) =>
          e.from === this.b.tenant.account &&
          e.to === w.destinationBase &&
          e.amount === w.amount &&
          e.spentNonces?.includes(w.nonce),
      ).length;
      if (made > 1) return `payout ${id} was made ${made} times`;
      if (made > 0 && status === 'failed') return `payout ${id} was made, and given back`;
    }
    return null;
  }

  async poll(): Promise<boolean> {
    await waited({ db, b: this.b }, '1 hour');
    this.rpc.ledger = this.b.ledger;
    try {
      for (let i = 0; i < 3; i++) await this.ingest.pollOnce();
      return true;
    } catch (error) {
      const { message } = error as Error;
      const expected = ['is not what it was when', 'was compared with the chain'];
      const why = expected.find((e) => message.includes(e));
      if (!why) throw error;
      this.count(`ingestion stopped: ${why}`);
      return false;
    }
  }

  /** As the reconciler does, with an RPC that is honest. */
  async reconcile(): Promise<string> {
    const { b, truth } = this;
    const { ledgerSeq } = await getCursor(db, b.tenant.id, 'main');
    if (ledgerSeq < b.ledger) return 'lagging';
    const from = await comparedThrough(db, b.asset);
    const through = b.ledger;
    const happened = truth.filter((e) => e.ledger > from && e.ledger <= through);
    let differences =
      from < through
        ? await compareEvents(db, b.asset, {
            from,
            through,
            movements: happened.flatMap((e) => movements(b.tenant.account, e)),
          })
        : [];
    if (typeof differences === 'string') return differences;
    if (differences.length === 0) differences = await eventsToCome(db, b.asset, through + 60);
    const { status } = await recordReconciliation(db, b.asset, {
      ledgerSeq: through,
      onChain: this.onChain,
      differences,
    });
    return status;
  }

  /** What is booked, and whether that is what happened. */
  async bookings() {
    const { rows: ids } = await db.query<{ event_id: string; direction: 'in' | 'out' }>(
      'SELECT DISTINCT event_id, direction FROM chain_events WHERE tenant_id = $1 ORDER BY 1, 2',
      [this.b.tenant.id],
    );
    const rows = [];
    for (const { event_id: id, direction } of ids) {
      rows.push(...(await listBookings(db, this.b.tenant.id, id, direction)));
    }
    return rows.map((r) => {
      const e = this.truth.find((x) => x.id === r.eventId);
      const nonces = (list: bigint[] | null) => [...(list ?? [])].map(String).sort().join();
      const right =
        e !== undefined &&
        r.txHash === e.txHash &&
        r.type === e.type &&
        r.from === e.from &&
        r.to === e.to &&
        r.amount === e.amount &&
        r.toMuxedId === e.toMuxedId &&
        (r.direction === 'in' || nonces(r.spentNonces) === nonces(e.spentNonces));
      return { ...r, right };
    });
  }

  async undo(eventId: string, direction: 'in' | 'out') {
    const { b } = this;
    const booked = await getBookedEvent(db, b.tenant.id, eventId, direction);
    const elsewhere =
      booked?.withdrawalId &&
      (await bookedElsewhere(db, await getWithdrawal(db, b.tenant.id, booked.withdrawalId)));
    // The chain is asked about that as well.
    const madeIn = (await this.bookings()).find((r) => r.eventId === elsewhere && r.right)?.eventId;
    if (madeIn) this.count('made elsewhere');
    const which = { eventId, direction, reason: 'x', actor: 'x', madeIn: madeIn ?? null };
    return this.maybe(`undo ${direction}`, () => db.tx((tx) => voidEvent(tx, b.tenant.id, which)));
  }

  reinstate(r: { eventId: string; direction: 'in' | 'out'; row: string }) {
    return this.maybe('reinstate', () =>
      db.tx((tx) =>
        reinstateEvent(tx, this.b.tenant.id, {
          eventId: r.eventId,
          direction: r.direction,
          row: r.row,
          reason: 'x',
          actor: 'x',
        }),
      ),
    );
  }

  /** As the worker and the command do: unless the chain says that it was made. */
  async cancel(id: string): Promise<boolean> {
    const w = await getWithdrawal(db, this.b.tenant.id, id);
    const unmade =
      typeof (await spentElsewhere(db, w)) === 'object'
        ? 'spent_elsewhere'
        : { unspentAt: this.b.ledger, signatureLedgers: TTL };
    if (typeof unmade === 'object' && this.remembers(w.nonce)) return false;
    const result = await db.tx((tx) =>
      failWithdrawal(tx, id, { code: 'cancelled', message: 'x' }, unmade),
    );
    this.count(`cancel: ${typeof result === 'object' ? 'until' : result}`);
    return result === 'failed';
  }

  async sign(id: string): Promise<void> {
    const { b } = this;
    const w = await getWithdrawal(db, b.tenant.id, id);
    const until = b.ledger + TTL;
    const attempt = await db.tx((tx) =>
      beginAttempt(tx, {
        withdrawal: w,
        tip: b.ledger,
        signedLedger: b.ledger,
        expirationLedger: until,
        func: 'f',
        auth: 'a',
      }),
    );
    if (attempt) this.signed.push({ w, until });
    if (attempt && this.spent(w.nonce) && !this.remembers(w.nonce)) {
      throw new Error(`payout ${id} was made, and is signed again`);
    }
    this.count(`sign: ${attempt ? 'done' : 'refused'}`);
    this.log.push(`sign ${attempt !== null}`);
  }

  /** Some of what was signed lands, together or not. */
  land(): void {
    const { b } = this;
    const ready = new Map<bigint, Withdrawal>();
    let left = this.onChain;
    for (const { w, until } of this.signed) {
      const possible = until > b.ledger && !this.remembers(w.nonce) && w.amount <= left;
      if (!possible || ready.has(w.nonce) || this.random() < 0.4) continue;
      ready.set(w.nonce, w);
      left -= w.amount;
    }
    const together = this.random() < 0.5 ? { spentNonces: [...ready.keys()] } : null;
    let last: PoolEvent | null = null;
    for (const w of ready.values()) {
      last =
        together && last
          ? { ...another(last), to: w.destinationBase, amount: w.amount }
          : b.payoutEvent(w, w.nonce, together ?? {});
      this.happens(last);
      this.count('paid');
    }
    this.log.push(`land ${ready.size}${together ? ' together' : ''}`);
  }

  async resume(): Promise<void> {
    await this.maybe('resume', () => this.b.resume({ despiteShortfall: true }));
  }

  async open(status: string): Promise<string[]> {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM withdrawals WHERE tenant_id = $1 AND status = $2 ORDER BY id',
      [this.b.tenant.id, status],
    );
    return rows.map((r) => r.id);
  }

  /** Signatures that have expired unused are over. */
  async close(): Promise<void> {
    const { ledger } = this.b;
    for (const id of await this.open('submitted')) {
      const attempt = await liveAttempt(db, id);
      const w = await getWithdrawal(db, this.b.tenant.id, id);
      if (!attempt || ledger < attempt.expirationLedger || this.remembers(w.nonce)) continue;
      if (ledger <= attempt.signedLedger + REMEMBERED) {
        await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger }));
      } else if (!this.spent(w.nonce)) {
        // Somebody looks for it on an explorer.
        const said = await db.tx((tx) => declareUnpaid(tx, w, { actor: 'x', reason: 'x' }));
        this.count(`unpaid: ${typeof said === 'object' ? Object.keys(said)[0] : said}`);
      }
    }
  }

  /** What an operator does who has seen what is wrong. Returns whether that is all. */
  async correct(thorough = true): Promise<boolean> {
    const skips = () => !thorough && this.random() < 0.1;
    for (const r of await this.bookings()) {
      if (r.status !== 'void' && !r.right && !skips()) await this.undo(r.eventId, r.direction);
    }
    const all = await this.bookings();
    const booked = new Set(
      all.filter((r) => r.status !== 'void').map((r) => `${r.eventId} ${r.direction}`),
    );
    for (const r of all) {
      if (r.status !== 'void' || !r.right || booked.has(`${r.eventId} ${r.direction}`)) continue;
      await this.reinstate(r);
    }
    const wrong = (await this.bookings()).some((r) => r.status !== 'void' && !r.right);
    if (!wrong) await this.back(1_000);
    return !wrong;
  }

  /** Things are put right, as far as somebody sees, and payouts are made. */
  async quiet(): Promise<void> {
    const { b } = this;
    this.rpc.events = [...this.truth];
    for (let round = 0; round < 3; round++) {
      b.ledger += 15;
      await this.poll();
      await this.close();
      await this.correct(false);
    }
    await this.poll();
    const status = await this.reconcile();
    this.log.push(`quiet ${status}`);
    this.count(`quiet: ${status}`);
    if (status === 'ok') await this.resume();
    for (let i = 0; i < 3; i++) {
      const [customer, amount] = [this.pick(this.customers)!, BigInt(1 + this.n(60))];
      await this.maybe('withdraw', () => b.withdraw(customer, amount, { fee: BigInt(this.n(3)) }));
    }
    await this.reconcile();
    for (const id of await this.open('pending')) if (this.random() < 0.7) await this.sign(id);
    if (this.random() < 0.6) this.land();
  }

  back(to: number): Promise<boolean> {
    return db.tx((tx) => rewindCursor(tx, this.b.tenant.id, to, this.b.ledger));
  }

  async step(): Promise<void> {
    const { b, rpc, truth } = this;
    const customer = this.pick(this.customers)!;
    const ids = [customer.muxedId, customer.muxedId, null, 5n];
    switch (this.n(22)) {
      case 0:
      case 1:
        this.log.push('deposit');
        return this.happens(
          b.event({ amount: BigInt(1 + this.n(100)), toMuxedId: this.pick(ids) ?? null }),
        );
      case 2: {
        const e = this.pick(rpc.events.filter((x) => truth.includes(x)));
        if (!e) return;
        const incoming = e.to === b.tenant.account;
        const lies: Partial<PoolEvent>[] = [
          e.from === b.tenant.account ? {} : { from: accountAddress() },
          { amount: e.amount + BigInt(1 + this.n(50)) },
          { amount: 0n },
          incoming ? { toMuxedId: this.pick(this.customers)!.muxedId } : { to: accountAddress() },
          incoming ? { toMuxedId: null } : { spentNonces: [] },
        ];
        const lie = { ...e, ...this.pick(lies)! };
        rpc.events = rpc.events.map((x) => (x === e ? lie : x));
        this.log.push(`lie about ${e.id}`);
        return;
      }
      case 3:
        this.log.push('invent');
        rpc.events.push(
          this.random() < 0.6
            ? b.event({ amount: BigInt(1 + this.n(80)), toMuxedId: this.pick(ids) ?? null })
            : b.event({
                from: b.tenant.account,
                to: accountAddress(),
                amount: BigInt(1 + this.n(20)),
                spentNonces: [],
              }),
        );
        return;
      case 4: {
        const id = this.pick([...(await this.open('pending')), ...(await this.open('submitted'))]);
        if (!id) return;
        const w = await getWithdrawal(db, b.tenant.id, id);
        rpc.events.push(b.payoutEvent(w, w.nonce));
        this.log.push('invent a payout');
        return;
      }
      case 5:
        rpc.events = [...truth];
        this.log.push('honest');
        return;
      case 6:
      case 7:
        this.log.push(`poll ${await this.poll()}`);
        return;
      case 8:
        this.log.push(`reconcile ${await this.reconcile()}`);
        return;
      case 9:
        await this.maybe('withdraw', () =>
          b.withdraw(customer, BigInt(1 + this.n(60)), { fee: BigInt(this.n(3)) }),
        );
        return;
      case 10: {
        const id = this.pick(await this.open('pending'));
        if (id) await this.sign(id);
        return;
      }
      case 11:
      case 16:
        return this.land();
      case 17:
      case 18:
        return this.quiet();
      case 19:
        if (this.random() < 0.7) return this.resume();
        // Days go by.
        for (let i = 0; i < 10; i++) {
          b.ledger += 15;
          await this.poll();
        }
        this.log.push('days');
        return;
      case 12: {
        // Mostly what is wrong. But whoever is asked can be wrong, too.
        const all = (await this.bookings()).filter((r) => r.status !== 'void');
        const which = this.random() < 0.85 ? all.filter((r) => !r.right) : all;
        const r = this.pick(which);
        if (!r) return;
        await this.undo(r.eventId, r.direction);
        this.log.push(`undo ${r.eventId} ${r.direction} ${r.status}`);
        return;
      }
      case 13: {
        const r = this.pick((await this.bookings()).filter((x) => x.status === 'void' && x.right));
        if (!r) return;
        await this.reinstate(r);
        this.log.push(`reinstate ${r.eventId}`);
        return;
      }
      case 14: {
        const to = 1_000 + this.n(Math.max(1, b.ledger - 1_000));
        this.log.push(`rewind ${to} ${await this.back(to)}`);
        return;
      }
      case 15: {
        const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
        if (item) {
          const assign = { id: item.id, customerId: customer.id, actor: 'api_key:x' };
          await this.maybe('assign', () =>
            as('api').tx((tx) => assignSuspense(tx, b.tenant.id, assign)),
          );
        }
        const move = {
          from: customer.id,
          to: this.pick(this.customers)!.id,
          asset: b.asset.id,
          amount: BigInt(1 + this.n(40)),
        };
        await this.maybe('transfer', () => as('api').tx((tx) => transfer(tx, b.tenant.id, move)));
        if (this.random() > 0.2) return;
        const lost = this.pick(await listLosses(db, b.tenant.id))?.eventId;
        await this.maybe('adjust', () =>
          db.tx((tx) =>
            adjust(tx, b.tenant.id, {
              asset: 'USDC',
              from: this.pick(['suspense', 'fees', customer.id])!,
              to: this.pick(['suspense', 'fees'])!,
              amount: BigInt(1 + this.n(20)),
              reason: 'x',
              actor: 'x',
              for: (this.random() < 0.7 && lost) || 'nothing',
            }),
          ),
        );
        return;
      }
      default: {
        b.ledger += 1 + this.n(12);
        const status = this.random() < 0.3 ? 'disabled' : 'active';
        await this.maybe('status', () =>
          as('api').tx((tx) =>
            setCustomerStatus(tx, b.tenant.id, customer.id, status, 'api_key:x'),
          ),
        );
        await this.close();
        const id = this.pick(await this.open('pending'));
        if (id && this.random() < 0.4) await this.cancel(id);
      }
    }
  }

  /** With what there is at the command line, and an RPC that tells the truth. */
  async recover(): Promise<string> {
    const { b, rpc } = this;
    rpc.events = [...this.truth];
    b.ledger += 20;
    for (let round = 0; round < 12; round++) {
      b.ledger += 20;
      await this.poll();
      await this.close();
      await this.correct();
    }
    await this.poll();
    return this.reconcile();
  }

  /** What can still be done about a payout is done. Returns what is stuck. */
  async settleAll(): Promise<string[]> {
    const { b } = this;
    const stuck: string[] = [];
    for (let i = 0; i < 14; i++) {
      b.ledger += 15;
      await this.poll();
      await this.reconcile();
    }
    await this.close();
    for (const id of await this.open('submitted')) {
      const w = await getWithdrawal(db, b.tenant.id, id);
      const a = (await liveAttempt(db, id))!;
      const said = await db.tx((tx) => declareUnpaid(tx, w, { actor: 'x', reason: 'x' }));
      const spent = `spent ${this.spent(w.nonce)}, remembered ${this.remembers(w.nonce)}`;
      const until = `signed ${a.signedLedger} until ${a.expirationLedger} at ${b.ledger}`;
      stuck.push(`${id} is submitted: ${JSON.stringify(said)}; ${spent}; ${until}`);
    }
    for (const id of await this.open('pending')) {
      if (!(await this.cancel(id))) stuck.push(`${id} is pending`);
    }
    return stuck;
  }
}

it('whatever happens, verify is content, and there is a way back', async () => {
  const seen: Record<string, number> = {};
  const failures: string[] = [];
  for (let run = Number(process.env['FROM'] ?? 0); run < RUNS; run++) {
    // `verify` reads everything, so what is there does not become more and more.
    if (run > 0 && run % 15 === 0) {
      await drop();
      await open();
    }
    const seed = SEED * 1_000 + run;
    const chaos = await Chaos.start(seed, seen);
    const { b } = chaos;
    const agreed = async (when: string) => {
      const violations = await checkInvariants(db, b.tenant.id);
      if (violations.length > 0) throw new Error(`${when}: ${JSON.stringify(violations)}`);
      const twice = await chaos.twice();
      if (twice) throw new Error(`${when}: ${twice}`);
    };
    try {
      for (let step = 1; step <= STEPS; step++) {
        await chaos.step();
        if (step % 10 === 0) await agreed(`after step ${step}`);
      }
      const verdict = await chaos.recover();
      await agreed('in the end');
      if (verdict !== 'ok') {
        const booked = await ledgerTotalAt(db, b.tenant.id, b.asset.id, b.ledger);
        const { ledgerSeq } = await getCursor(db, b.tenant.id, 'main');
        throw new Error(
          `${verdict}; booked ${booked}, on the chain ${chaos.onChain}; at ${ledgerSeq} of ${b.ledger}`,
        );
      }
      const stuck = await chaos.settleAll();
      await agreed('when everything is settled');
      if (stuck.length > 0) throw new Error(`stuck: ${stuck.join(', ')}`);
      chaos.count('there was a way back');
    } catch (error) {
      failures.push(
        `seed ${seed}: ${(error as Error).stack}\n  ${chaos.log.slice(-15).join('; ')}`,
      );
    }
  }
  if (process.env['CHAOS_SHOW']) console.log(JSON.stringify(seen, null, 1));
  expect(failures).toEqual([]);
  expect(seen['there was a way back']).toBe(RUNS);
  // Otherwise this says little.
  expect(seen['paid']).toBeGreaterThan(RUNS);
}, 3_600_000);
