/**
 * One RPC lies now and then, and an operator corrects things in any order, rightly or wrongly. In
 * the end everybody is honest. Whatever happened: `verify` has nothing to say, nobody has been
 * paid twice, and the commands that there are lead back to books that equal the chain.
 */
import {
  adjust,
  assignSuspense,
  beginAttempt,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  comparedThrough,
  compareEvents,
  type Database,
  eventsToCome,
  failWithdrawal,
  getCursor,
  getWithdrawal,
  LedgerError,
  ledgerSink,
  ledgerTotalAt,
  listBookings,
  listSuspense,
  liveAttempt,
  movements,
  type PoolEvent,
  recordReconciliation,
  reinstateEvent,
  rewindCursor,
  setCustomerStatus,
  transfer,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { RpcEventSource } from '@muxledger/stellar';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc } from '../helpers/fake-rpc.js';
import { accountAddress, Books } from '../helpers/fixtures.js';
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
  readonly signed: Withdrawal[] = [];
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
    return new Chaos(b, customers, numbers(seed), seen);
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
    const row = (await this.bookings()).find(
      (r) => r.eventId === eventId && r.direction === direction && r.status !== 'void',
    );
    const payout = row?.withdrawalId
      ? await getWithdrawal(db, b.tenant.id, row.withdrawalId)
      : null;
    return this.maybe(`undo ${direction}`, () =>
      db.tx((tx) =>
        voidEvent(tx, b.tenant.id, {
          eventId,
          direction,
          reason: 'x',
          actor: 'x',
          signatureLedgers: TTL,
          ...(payout && { payout: { spent: this.spent(payout.nonce), ledger: b.ledger } }),
        }),
      ),
    );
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

  async cancel(id: string): Promise<void> {
    const w = await getWithdrawal(db, this.b.tenant.id, id);
    if (this.spent(w.nonce)) return;
    const unmade = { unspentAt: this.b.ledger, signatureLedgers: TTL };
    const result = await db.tx((tx) =>
      failWithdrawal(tx, id, { code: 'cancelled', message: 'x' }, unmade),
    );
    this.count(`cancel: ${typeof result === 'object' ? 'until' : result}`);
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
    for (const id of await this.open('submitted')) {
      const attempt = await liveAttempt(db, id);
      const w = await getWithdrawal(db, this.b.tenant.id, id);
      if (!attempt || this.spent(w.nonce)) continue;
      await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: this.b.ledger }));
    }
  }

  back(to: number): Promise<boolean> {
    return db.tx((tx) => rewindCursor(tx, this.b.tenant.id, to, this.b.ledger));
  }

  async step(): Promise<void> {
    const { b, rpc, truth } = this;
    const customer = this.pick(this.customers)!;
    const ids = [customer.muxedId, customer.muxedId, null, 5n];
    switch (this.n(17)) {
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
        if (!id) return;
        const w = await getWithdrawal(db, b.tenant.id, id);
        const attempt = await db.tx((tx) =>
          beginAttempt(tx, {
            withdrawal: w,
            tip: b.ledger,
            signedLedger: b.ledger,
            expirationLedger: b.ledger + TTL,
            func: 'f',
            auth: 'a',
          }),
        );
        if (attempt) this.signed.push(w);
        this.count(`sign: ${attempt ? 'done' : 'refused'}`);
        this.log.push(`sign ${attempt !== null}`);
        return;
      }
      case 11: {
        const w = this.pick(this.signed.filter((x) => !this.spent(x.nonce)));
        if (!w || w.amount > this.onChain) return;
        const { rows } = await db.query<{ until: string }>(
          `SELECT max(expiration_ledger) AS until FROM withdrawal_attempts WHERE withdrawal_id = $1`,
          [w.id],
        );
        if (Number(rows[0]!.until) <= b.ledger) return;
        this.happens(b.payoutEvent(w, w.nonce));
        this.count('paid');
        this.log.push('land');
        return;
      }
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
          const assign = { id: item.id, customerId: customer.id, actor: 'x' };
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
        await this.maybe('adjust', () =>
          db.tx((tx) =>
            adjust(tx, b.tenant.id, {
              asset: 'USDC',
              from: this.pick(['suspense', 'fees', customer.id])!,
              to: this.pick(['suspense', 'fees'])!,
              amount: BigInt(1 + this.n(20)),
              reason: 'x',
              actor: 'x',
            }),
          ),
        );
        return;
      }
      default: {
        b.ledger += 1 + this.n(12);
        const status = this.random() < 0.3 ? 'disabled' : 'active';
        await this.maybe('status', () =>
          as('api').tx((tx) => setCustomerStatus(tx, b.tenant.id, customer.id, status, 'x')),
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
      for (const r of await this.bookings()) {
        if (r.status !== 'void' && !r.right) await this.undo(r.eventId, r.direction);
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
    }
    await this.poll();
    return this.reconcile();
  }
}

it('whatever happens, verify is content, and there is a way back', async () => {
  const seen: Record<string, number> = {};
  const failures: string[] = [];
  for (let run = 0; run < RUNS; run++) {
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
}, 3_600_000);
