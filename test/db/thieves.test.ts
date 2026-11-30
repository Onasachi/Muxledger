/**
 * The RPC that serves events lies in the interest of thieves, who ask for whatever they are
 * credited with, or pass it on first. Now and then somebody follows the runbook, to the letter,
 * with the second RPC. Thieves never get more than they brought, and what is left in the end is
 * everybody else's.
 */
import {
  adjust,
  bookedElsewhere,
  type Customer,
  checkInvariants,
  customerBalances,
  type Database,
  failWithdrawal,
  getWithdrawal,
  LedgerError,
  listBookings,
  listLosses,
  resumeWithdrawals,
  rewindCursor,
  transfer,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { payouts } from '../helpers/fake-rpc.js';
import {
  follows,
  happens,
  isHonestAgain,
  passes,
  type Scene,
  scene,
  verdict,
  waited,
} from '../helpers/two-rpcs.js';

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

const open = async () => {
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
};
beforeAll(open);
afterAll(() => drop());

const RUNS = Number(process.env['THIEVES_RUNS'] ?? 12);
const STEPS = Number(process.env['THIEVES_STEPS'] ?? 80);
const SEED = Number(process.env['THIEVES_SEED'] ?? 1);
const TTL = 30;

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

class Robbery {
  readonly log: string[] = [];
  readonly brought = new Map<string, bigint>();
  readonly got = new Map<string, bigint>();
  /** What the business has borne that may come back. */
  lent = 0n;
  /** Somebody has decided to leave payouts stopped. */
  stopped = false;

  constructor(
    readonly s: Scene,
    readonly thieves: Customer[],
    readonly victims: Customer[],
    readonly random: () => number,
    readonly seen: Record<string, number>,
  ) {}

  n(max: number): number {
    return Math.floor(this.random() * max);
  }
  pick<T>(list: T[]): T | undefined {
    return list.length > 0 ? list[this.n(list.length)] : undefined;
  }
  note(what: string): void {
    this.log.push(what);
    const kind = what.replace(/ \d.*$/, '');
    this.seen[kind] = (this.seen[kind] ?? 0) + 1;
  }
  async maybe<T>(work: () => Promise<T>): Promise<T | null> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return null;
    }
  }

  isThief = (id: string) => this.thieves.some((t) => t.id === id);
  async balance(c: Customer) {
    return (
      (await customerBalances(db, this.s.b.tenant.id, c.id))[0] ?? { balance: 0n, available: 0n }
    );
  }
  sumOf = (of: Map<string, bigint>, who: Customer[]) =>
    who.reduce((sum, c) => sum + (of.get(c.id) ?? 0n), 0n);

  deposit(c: Customer, amount: bigint): void {
    happens(this.s, this.s.b.event({ amount, toMuxedId: c.muxedId }));
    this.brought.set(c.id, (this.brought.get(c.id) ?? 0n) + amount);
  }

  async poll(): Promise<void> {
    await waited(this.s, '1 hour');
    try {
      for (let i = 0; i < 2; i++) await this.s.ingest.pollOnce();
    } catch (error) {
      const { message } = error as Error;
      const expected = ['is not what it was when', 'was compared with the chain'];
      if (!expected.some((e) => message.includes(e))) throw error;
      this.note('ingestion stopped');
    }
  }

  async submitted(): Promise<Withdrawal[]> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM withdrawals WHERE tenant_id = $1 AND status = 'submitted' ORDER BY id`,
      [this.s.b.tenant.id],
    );
    return Promise.all(rows.map((r) => getWithdrawal(db, this.s.b.tenant.id, r.id)));
  }

  /** The worker. What a thief has a signature for lands at once; of others, some. */
  async work(): Promise<void> {
    const { s } = this;
    await db.query(
      `UPDATE withdrawals SET next_attempt_at = now(), lease_until = NULL
        WHERE tenant_id = $1 AND status IN ('pending','submitted')`,
      [s.b.tenant.id],
    );
    const { worker } = payouts(as('withdrawals'), s.liar, {
      proof: s.honest,
      authTtlLedgers: TTL,
      concurrency: 20,
    });
    await worker.processOnce();
    for (const w of await this.submitted()) {
      const thief = this.isThief(w.customerId);
      if (s.honest.spent.has(w.nonce) || (!thief && this.random() < 0.5)) continue;
      happens(s, s.b.payoutEvent(w, w.nonce));
      this.got.set(w.customerId, (this.got.get(w.customerId) ?? 0n) + w.amount);
      this.note(`paid a ${thief ? 'thief' : 'victim'}`);
    }
  }

  async step(): Promise<void> {
    const { s } = this;
    const { b, liar } = s;
    const thief = this.pick(this.thieves)!;
    const victim = this.pick(this.victims)!;
    switch (this.n(20)) {
      case 0:
        this.deposit(victim, BigInt(100 + this.n(400)));
        return this.note('a victim brings something');
      case 1:
        this.deposit(thief, BigInt(50 + this.n(50)));
        return this.note('a thief brings something');
      case 2:
        liar.events.push(b.event({ amount: BigInt(100 + this.n(400)), toMuxedId: thief.muxedId }));
        passes(s, b.ledger);
        return this.note('a deposit is made up');
      case 3: {
        const e = this.pick(
          liar.events.filter((x) => x.to === b.tenant.account && x.ledger > b.ledger - 5),
        );
        if (!e) return;
        liar.events = liar.events.map((x) => (x === e ? { ...x, toMuxedId: thief.muxedId } : x));
        return this.note('a deposit is given to a thief');
      }
      case 4: {
        const w = this.pick(await this.submitted());
        if (!w || s.honest.spent.has(w.nonce)) return;
        liar.events.push(b.payoutEvent(w, w.nonce));
        passes(s, b.ledger);
        return this.note(
          `a payout of a ${this.isThief(w.customerId) ? 'thief' : 'victim'} is made up`,
        );
      }
      case 5: {
        const e = this.pick(liar.events.filter((x) => x.ledger > b.ledger - 3));
        if (!e) return;
        liar.events = liar.events.filter((x) => x !== e);
        return this.note('an event is hidden');
      }
      case 6:
      case 7: {
        const to = this.pick(this.thieves)!;
        const { available: amount } = await this.balance(thief);
        if (amount <= 0n || to === thief) return;
        const move = { from: thief.id, to: to.id, asset: b.asset.id, amount };
        await this.maybe(() => as('api').tx((tx) => transfer(tx, b.tenant.id, move)));
        return this.note('a thief passes it on');
      }
      case 8:
      case 9:
      case 10: {
        const { available } = await this.balance(thief);
        if (available <= 0n) return;
        await this.maybe(() => b.withdraw(thief, available));
        return this.note('a thief asks for a payout');
      }
      case 11:
      case 12: {
        const { available } = await this.balance(victim);
        if (available < 50n) return;
        await this.maybe(() => b.withdraw(victim, available / 4n));
        return this.note('a victim asks for a payout');
      }
      case 13:
      case 14:
        // Before anybody compares, there is time to ask for it.
        await this.poll();
        return this.note('read');
      case 15:
      case 16:
      case 17:
        await this.poll();
        this.note(`the books are ${(await verdict(s))?.status}`);
        return this.work();
      default:
        if ((await b.tenantNow()).withdrawalsPausedAt) return this.recover();
        passes(s, b.ledger + 1 + this.n(10));
    }
  }

  /** The runbook, "Books and chain disagree". Returns whether payouts go on. */
  async recover(): Promise<void> {
    const { s } = this;
    const { b, honest } = s;
    isHonestAgain(s);
    for (let round = 0; round < 8; round++) {
      await follows(s, 40).catch(() => {});
      await this.poll();
      if ((await verdict(s))?.status === 'ok') break;
      await this.correct();
      await this.poll();
    }
    const status = (await verdict(s))?.status;
    if (status !== 'ok') throw new Error(`no way back: ${status}`);
    if (this.random() < 0.5) await this.tooQuick();
    // 7.
    for (let round = 0; round < 2; round++) {
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM withdrawals WHERE tenant_id = $1 AND status = 'pending' AND unfunded > 0`,
        [b.tenant.id],
      );
      let later = false;
      for (const { id } of rows) {
        const w = await getWithdrawal(db, b.tenant.id, id);
        if (honest.spent.has(w.nonce)) continue;
        const unmade = { unspentAt: honest.ledger, signatureLedgers: TTL };
        const failed = await db.tx((tx) =>
          failWithdrawal(tx, id, { code: 'cancelled', message: 'x' }, unmade),
        );
        this.note(`cancelled: ${typeof failed === 'string' ? failed : 'until'}`);
        later ||= failed !== 'failed';
      }
      // Somebody does not wait for that.
      if (!later || this.random() < 0.3) break;
      for (let i = 0; i < 6; i++) await follows(s, 20);
      await this.poll();
      await verdict(s);
    }
    // What has come back since is the business's.
    while (this.lent > 0n) {
      const { lent } = this;
      const back = await this.maybe(() => this.charge('suspense', 'fees', lent));
      this.lent = 0n;
      if (back) this.note('it came back');
    }
    // 8.
    for (let i = 0; i < 2; i++) {
      const paused = (await b.tenantNow()).withdrawalsPausedAt;
      if (!paused) return;
      const resumed = await this.maybe(() =>
        as('api').tx((tx) => resumeWithdrawals(tx, b.tenant.id, 'api_key:1', paused)),
      );
      if (resumed) return this.note('resumed');
      // Somebody has to bear it: whoever has it.
      for (const thief of this.thieves) {
        for (const { eventId, short } of await listLosses(db, b.tenant.id)) {
          let { available: amount } = await this.balance(thief);
          if (short < amount) amount = short;
          if (amount <= 0n) continue;
          await this.charge(thief.id, 'suspense', amount, eventId);
          this.note('charged');
        }
      }
    }
    this.note('left stopped');
    this.stopped = true;
  }

  charge(from: string, to: string, amount: bigint, about?: string) {
    const charge = { asset: 'USDC', from, to, amount, ...(about && { for: about }) };
    return db.tx((tx) =>
      adjust(tx, this.s.b.tenant.id, { ...charge, reason: 'x', actor: 'cli:ops' }),
    );
  }

  /** The business bears what payouts still hold that are not made. That is not missing yet. */
  async tooQuick(): Promise<void> {
    const { b } = this.s;
    const borne = new Map<string, bigint>();
    for (const { eventId, customerId, short, payouts } of await listLosses(db, b.tenant.id)) {
      if (!customerId || payouts.length === 0) continue;
      const { rows } = await db.query<{ held: string }>(
        `SELECT COALESCE(sum(unfunded), 0) AS held FROM withdrawals
          WHERE id = ANY($1) AND status = 'pending'`,
        [payouts],
      );
      let amount = BigInt(rows[0]!.held) - (borne.get(customerId) ?? 0n);
      if (short < amount) amount = short;
      if (amount <= 0n) continue;
      borne.set(customerId, (borne.get(customerId) ?? 0n) + amount);
      await this.charge('fees', 'suspense', amount, eventId);
      this.lent += amount;
      this.note('somebody was too quick');
    }
  }

  /** 4. and 5. */
  async correct(): Promise<void> {
    const { b, honest } = this.s;
    const { rows } = await db.query<{ event_id: string; direction: 'in' | 'out' }>(
      `SELECT event_id, direction FROM chain_events
        WHERE tenant_id = $1 AND status <> 'void' ORDER BY event_id`,
      [b.tenant.id],
    );
    const known = new Set(rows.map((r) => r.event_id));
    let before = b.ledger;
    for (const e of honest.events) if (!known.has(e.id)) before = Math.min(before, e.ledger - 1);
    const nonces = (list: bigint[] | null | undefined) =>
      [...(list ?? [])].map(String).sort().join();
    for (const { event_id: eventId, direction } of rows) {
      const [booked] = await listBookings(db, b.tenant.id, eventId, direction);
      const e = honest.events.find((x) => x.id === eventId);
      const right =
        e !== undefined &&
        e.amount === booked!.amount &&
        e.toMuxedId === booked!.toMuxedId &&
        e.from === booked!.from &&
        e.to === booked!.to &&
        (direction === 'in' || nonces(e.spentNonces) === nonces(booked!.spentNonces));
      if (right) continue;
      before = Math.min(before, booked!.ledger - 1);
      const elsewhere =
        booked!.withdrawalId &&
        (await bookedElsewhere(db, await getWithdrawal(db, b.tenant.id, booked!.withdrawalId)));
      const madeIn = honest.events.some((x) => x.id === elsewhere) ? elsewhere : null;
      const which = { eventId, direction, reason: 'x', actor: 'cli:ops', madeIn } as const;
      const undone = await db.tx((tx) => voidEvent(tx, b.tenant.id, which));
      const what = undone.madeIn
        ? 'was made elsewhere'
        : undone.reopened
          ? 'is open again'
          : 'is gone';
      this.note(`undone, and ${what}`);
    }
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, Math.max(1_000, before), honest.ledger));
  }
}

it('thieves get no more than they brought, and everybody else has what is theirs', async () => {
  const seen: Record<string, number> = {};
  const failures: string[] = [];
  for (let run = Number(process.env['FROM'] ?? 0); run < RUNS; run++) {
    // `verify` reads everything, so what is there does not become more and more.
    if (run > 0 && run % 15 === 0) {
      await drop();
      await open();
    }
    const seed = SEED * 1_000 + run;
    // What the pool held when its asset was listed is there as well, and bears nothing by itself.
    const s = await scene(db, 5_000n, run % 2 === 0 ? 0n : 3_000n);
    const { b } = s;
    const thieves = [s.thief, await b.customer(), await b.customer()];
    const victims = [s.victim, await b.customer()];
    const r = new Robbery(s, thieves, victims, numbers(seed), seen);
    r.brought.set(s.victim.id, 5_000n);
    // The business has some of its own.
    const house = await b.customer();
    r.deposit(house, 100_000n);
    await r.poll();
    await r.charge(house.id, 'fees', 100_000n);
    const check = () => {
      const [brought, got] = [r.sumOf(r.brought, thieves), r.sumOf(r.got, thieves)];
      if (got > brought) throw new Error(`thieves brought ${brought}, and got ${got}`);
    };
    try {
      for (let step = 0; step < STEPS && !r.stopped; step++) {
        await r.step();
        check();
      }
      await r.recover();
      for (let i = 0; i < 4; i++) {
        await r.work();
        check();
        await follows(s, 60);
        await r.poll();
        await verdict(s);
      }
      const violations = await checkInvariants(db, b.tenant.id);
      if (violations.length > 0) throw new Error(JSON.stringify(violations));
      for (const victim of victims) {
        const { balance } = await r.balance(victim);
        const theirs = (r.brought.get(victim.id) ?? 0n) - (r.got.get(victim.id) ?? 0n);
        if (balance !== theirs) throw new Error(`a victim has ${balance} of ${theirs}`);
      }
      r.note('over');
    } catch (error) {
      failures.push(`seed ${seed}: ${(error as Error).stack}\n  ${r.log.slice(-40).join('; ')}`);
    }
  }
  if (process.env['THIEVES_SHOW']) console.log(JSON.stringify(seen, null, 1));
  expect(failures).toEqual([]);
  expect(seen['over']).toBe(RUNS);
  // Otherwise this says little.
  for (const what of ['paid a thief', 'paid a victim', 'a deposit is made up', 'resumed']) {
    expect(seen[what], what).toBeGreaterThan(RUNS / 2);
  }
}, 3_600_000);
