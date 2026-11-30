/**
 * Backups are put back, and disks, again and again, while the chain goes on and forgets, and an RPC
 * says only by and by how far it is. The business repeats what it asked for, operators cancel and
 * resume. Nothing is paid twice, or given back after it was paid, and nothing is stuck in the end.
 */
import { randomBytes } from 'node:crypto';
import {
  bookAsPayout,
  type Customer,
  checkInvariants,
  customerBalances,
  Database,
  declareUnpaid,
  failWithdrawal,
  getCursor,
  getTenant,
  getWithdrawal,
  LedgerError,
  liveAttempt,
  migrate,
  noticeGap,
  pinNetwork,
  ROLES,
  requestWithdrawal,
  resumeWithdrawals,
  spentElsewhere,
} from '@muxledger/core';
import { xdr } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterAll, expect, inject, it } from 'vitest';
import { asRole, MIGRATIONS, type RoleName } from '../helpers/db.js';
import { FakeRpc, ingestor, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, Books } from '../helpers/fixtures.js';

const RUNS = Number(process.env['RESTORES_RUNS'] ?? 4);
const STEPS = Number(process.env['RESTORES_STEPS'] ?? 120);
const SEED = Number(process.env['RESTORES_SEED'] ?? 1);
/** Ledgers for which the chain knows that a nonce was spent. */
const REMEMBERED = 150;
const TTL = 20;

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

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: inject('databaseUrl') });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** The same cluster, on the same timeline. Some time has passed in which nobody has read. */
async function asItWas(url: string): Promise<void> {
  const owner = new Database({ connectionString: url, max: 1 });
  await owner.query(
    'UPDATE deployment SET lineage = current_lineage(), lineage_signed = current_lineage()',
  );
  await owner.query(`UPDATE ingest_cursor SET polled_at = polled_at - interval '3 minutes'`);
  await owner.close();
}

const names: string[] = [];
const newName = (): string => {
  const name = `restores_${randomBytes(6).toString('hex')}`;
  names.push(name);
  return name;
};
afterAll(async () => {
  for (const name of names) await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
});

/** A database, and whoever is connected to it. */
class Cluster {
  readonly #open = new Map<RoleName, Database>();
  constructor(readonly name: string) {}
  get url(): string {
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${this.name}`;
    return url.href;
  }
  as(role: RoleName): Database {
    const known = this.#open.get(role);
    if (known) return known;
    const db = new Database({ connectionString: asRole(this.url, ROLES[role]), max: 4 });
    this.#open.set(role, db);
    return db;
  }
  async close(): Promise<void> {
    await Promise.all([...this.#open.values()].map((db) => db.close()));
    this.#open.clear();
  }
}

interface Request {
  key: string;
  customer: Customer;
  amount: bigint;
  destination: string;
}

class History {
  readonly log: string[] = [];
  readonly rpc: FakeRpc;
  readonly requests: Request[] = [];
  readonly byNonce = new Map<bigint, Request>();
  readonly signatures: { nonce: bigint; until: number }[] = [];
  /** When payouts were made, as often as they were. */
  readonly made = new Map<bigint, number[]>();
  readonly backups: string[] = [];
  onChain = 0n;

  private constructor(
    public cluster: Cluster,
    /** The chain. (What it was created in is put back now and then.) */
    readonly b: Books,
    readonly customers: Customer[],
    readonly random: () => number,
    readonly seen: Record<string, number>,
  ) {
    this.rpc = FakeRpc.of(b);
    this.rpc.rememberedFor = REMEMBERED;
    this.rpc.balance = () => this.onChain;
  }

  static async start(seed: number, seen: Record<string, number>): Promise<History> {
    const cluster = new Cluster(newName());
    await admin(`CREATE DATABASE ${cluster.name}`);
    const owner = new Database({ connectionString: cluster.url, max: 2 });
    await migrate(owner, MIGRATIONS);
    await pinNetwork(owner, 'x');
    await owner.close();
    const b = await Books.create(cluster.as('app'));
    const customers = [await b.customer(), await b.customer(), await b.customer()];
    return new History(cluster, b, customers, numbers(seed), seen);
  }

  n = (max: number): number => Math.floor(this.random() * max);
  pick<T>(list: T[]): T | undefined {
    return list.length > 0 ? list[this.n(list.length)] : undefined;
  }
  count(what: string): void {
    this.seen[what] = (this.seen[what] ?? 0) + 1;
  }
  get db(): Database {
    return this.cluster.as('app');
  }
  async maybe(what: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
      this.count(`${what}: done`);
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      this.count(`${what}: ${error.code}`);
    }
  }

  passes(ledgers: number): void {
    const { b, rpc } = this;
    b.ledger += ledgers;
    rpc.ledger = b.ledger;
    rpc.spent.clear();
    for (const [nonce, ledgers] of this.made) {
      const until = Math.max(
        ledgers.at(-1)! + REMEMBERED - 1,
        ...this.signatures.filter((s) => s.nonce === nonce).map((s) => s.until),
      );
      if (until >= b.ledger) rpc.spent.add(nonce);
    }
  }

  async poll(): Promise<void> {
    const { rpc } = this;
    const waited = () =>
      this.db.query(`UPDATE ingest_cursor SET advanced_at = advanced_at - interval '2 hours'`);
    await waited();
    const ingest = ingestor(this.cluster.as('ingestor'), this.b.tenant, rpc);
    const tip = rpc.ledger;
    if (this.random() < 0.5) {
      // Never far ahead of what was read.
      const { ledgerSeq } = await getCursor(this.db, this.b.tenant.id, 'main');
      for (let at = ledgerSeq + 15; at < tip; at += 15) {
        rpc.ledger = at;
        await ingest.pollOnce();
        await waited();
      }
      rpc.ledger = tip;
    }
    for (let i = 0; i < 2; i++) await ingest.pollOnce();
  }

  async reconcile(): Promise<string | undefined> {
    const reconcile = reconciler(this.cluster.as('reconciler'), this.rpc);
    return (await reconcile.reconcileTenant(this.b.tenant.id))[0]?.status;
  }

  /** The worker, and what comes of what it signs. */
  async work(): Promise<void> {
    await this.db.query(
      `UPDATE withdrawals SET next_attempt_at = now(), lease_until = NULL
        WHERE status IN ('pending','submitted')`,
    );
    const { worker, signed } = payouts(this.cluster.as('withdrawals'), this.rpc, {
      authTtlLedgers: TTL,
      concurrency: 20,
    });
    await worker.processOnce();
    for (const entry of signed) {
      const { credentials } = xdr.SorobanAuthorizationEntry.fromXdr(entry, 'base64');
      const { nonce: spent, signatureExpirationLedger: until } = (
        credentials as unknown as {
          addressV2: { nonce: bigint; signatureExpirationLedger: number };
        }
      ).addressV2;
      const nonce = BigInt(spent);
      const request = this.byNonce.get(nonce)!;
      if (this.signatures.some((s) => s.nonce === nonce && s.until === until)) continue;
      this.signatures.push({ nonce, until });
      this.count('signed');
      if (this.made.has(nonce) && !this.rpc.spent.has(nonce)) {
        throw new Error(`payout ${request.key} was made, is forgotten, and is signed again`);
      }
    }
  }

  async ask(request: Request): Promise<void> {
    await this.maybe('request', async () => {
      const w = await this.db.tx((tx) =>
        requestWithdrawal(tx, this.b.tenant.id, {
          customerId: request.customer.id,
          asset: this.b.asset.id,
          amount: request.amount,
          destination: request.destination,
          idempotencyKey: request.key,
        }),
      );
      this.byNonce.set(w.nonce, request);
    });
  }

  /** What an operator does about a payout. */
  async cancel(id: string): Promise<void> {
    const { db, rpc, b } = this;
    const w = await getWithdrawal(db, b.tenant.id, id);
    const elsewhere = await spentElsewhere(db, w);
    if (typeof elsewhere === 'object' && 'fits' in elsewhere) {
      const which = { eventId: elsewhere.fits, reason: 'x', actor: 'x' };
      return this.maybe('settle', () => db.tx((tx) => bookAsPayout(tx, b.tenant.id, which)));
    }
    if (rpc.spent.has(w.nonce) && elsewhere === 'no') return;
    const unmade =
      elsewhere === 'no'
        ? { unspentAt: rpc.ledger, signatureLedgers: TTL }
        : ('spent_elsewhere' as const);
    const failed = await db.tx((tx) =>
      failWithdrawal(tx, id, { code: 'cancelled', message: 'x' }, unmade),
    );
    if (failed === 'replaced') await noticeGap(db, rpc.ledger);
    this.count(`cancel: ${typeof failed === 'object' ? 'until' : failed}`);
  }

  async resume(): Promise<void> {
    const { db, b } = this;
    const { withdrawalsPausedAt: since } = await getTenant(db, b.tenant.id);
    if (!since) return;
    await this.maybe('resume', () =>
      db.tx((tx) => resumeWithdrawals(tx, b.tenant.id, 'x', since, { despiteShortfall: true })),
    );
  }

  async open(status: string): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>(
      'SELECT id FROM withdrawals WHERE status = $1 ORDER BY id',
      [status],
    );
    return rows.map((r) => r.id);
  }

  async step(): Promise<void> {
    const { b, rpc } = this;
    switch (this.n(16)) {
      case 0:
      case 1: {
        const amount = BigInt(50 + this.n(200));
        rpc.events.push(b.event({ amount, toMuxedId: this.pick(this.customers)!.muxedId }));
        this.onChain += amount;
        this.log.push('deposit');
        return this.passes(0);
      }
      case 2:
      case 3:
      case 4: {
        const customer = this.pick(this.customers)!;
        const [has] = await customerBalances(this.db, b.tenant.id, customer.id);
        if (!has || has.available < 10n) return;
        const amount = BigInt(5 + this.n(Math.min(40, Number(has.available) - 5)));
        const key = `k${this.requests.length}`;
        const request = { key, customer, amount, destination: accountAddress() };
        this.requests.push(request);
        this.log.push(`request ${key}`);
        return this.ask(request);
      }
      case 5: {
        // The business repeats what has been lost.
        const request = this.pick(this.requests);
        if (!request) return;
        const { rowCount } = await this.db.query('SELECT 1 FROM withdrawals WHERE idem_key = $1', [
          request.key,
        ]);
        if (rowCount) return;
        this.log.push(`repeat ${request.key}`);
        return this.ask(request);
      }
      case 6:
      case 7:
      case 8:
        await this.poll();
        this.log.push(`reconcile ${await this.reconcile()}`);
        return this.work();
      case 9:
      case 10: {
        const s = this.pick(
          this.signatures.filter((x) => {
            const { amount } = this.byNonce.get(x.nonce)!;
            return x.until > b.ledger && !rpc.spent.has(x.nonce) && amount <= this.onChain;
          }),
        );
        if (!s) return;
        const { amount, destination, key } = this.byNonce.get(s.nonce)!;
        const e = b.event({
          from: b.tenant.account,
          to: destination,
          amount,
          spentNonces: [s.nonce],
        });
        rpc.events.push(e);
        this.onChain -= amount;
        this.made.set(s.nonce, [...(this.made.get(s.nonce) ?? []), e.ledger]);
        this.count('made');
        this.log.push(`made ${key}`);
        return this.passes(0);
      }
      case 11:
        this.passes(1 + this.n(25));
        this.log.push('time');
        return this.poll();
      case 12: {
        const id = this.pick(await this.open('pending'));
        if (id) await this.cancel(id);
        return;
      }
      case 13:
        if (this.random() < 0.6) return;
        for (let i = 0; i < 12; i++) {
          this.passes(15);
          if (this.random() < 0.8) await this.poll();
        }
        this.log.push('days');
        return;
      case 14:
        return this.resume();
      default: {
        const name = newName();
        if (this.backups.length === 0 || this.random() < 0.5) {
          await this.cluster.close();
          await admin(`CREATE DATABASE ${name} TEMPLATE ${this.cluster.name}`);
          this.backups.push(name);
          this.log.push('backup');
          return;
        }
        // It is kept as it is, and started from.
        const backup = this.pick(this.backups.slice(-2))!;
        await this.cluster.close();
        await admin(`CREATE DATABASE ${name} TEMPLATE ${backup}`);
        this.cluster = new Cluster(name);
        const disk = this.random() < 0.5;
        if (disk) await asItWas(this.cluster.url);
        this.count(disk ? 'disk put back' : 'put back');
        this.log.push(`put back ${disk ? 'a disk ' : ''}at ${b.ledger}`);
      }
    }
  }

  /** What must not be so at any time. */
  async check(): Promise<void> {
    const key = (nonce: bigint) => this.byNonce.get(nonce)!.key;
    for (const [nonce, ledgers] of this.made) {
      if (ledgers.length > 1) throw new Error(`${key(nonce)} was made ${ledgers.length} times`);
    }
    const { rows } = await this.db.query<{ nonce: string; status: string }>(
      `SELECT nonce, status FROM withdrawals WHERE status IN ('failed','confirmed')`,
    );
    for (const { nonce: text, status } of rows) {
      const nonce = BigInt(text);
      if (status === 'failed' && this.made.has(nonce)) {
        throw new Error(`${key(nonce)} was made, and given back`);
      }
      if (status === 'confirmed' && !this.made.has(nonce)) {
        throw new Error(`${key(nonce)} is confirmed, and was not made`);
      }
    }
  }

  /** Everything is read, and what is open is over. */
  async end(): Promise<void> {
    const { b } = this;
    // (Nothing new is signed.)
    this.rpc.transferError = 'HostError: Error(Contract, #13)';
    for (let round = 0; round < 30; round++) {
      this.passes(15);
      await this.poll();
      await this.reconcile();
      await this.resume();
      await this.work();
      for (const id of await this.open('submitted')) {
        const w = await getWithdrawal(this.db, b.tenant.id, id);
        if (round <= 20 || this.made.has(w.nonce) || !(await liveAttempt(this.db, id))) continue;
        await this.db.tx((tx) => declareUnpaid(tx, w, { actor: 'x', reason: 'x' }));
      }
      for (const id of await this.open('pending')) await this.cancel(id);
      await this.check();
    }
    const open = [...(await this.open('pending')), ...(await this.open('submitted'))];
    if (open.length > 0) throw new Error(`stuck: ${open.join(', ')}`);
    const violations = await checkInvariants(this.db);
    if (violations.length > 0) throw new Error(JSON.stringify(violations));
  }
}

it('whatever is put back, nothing is paid twice, or given back after it was paid', async () => {
  const seen: Record<string, number> = {};
  const failures: string[] = [];
  for (let run = Number(process.env['FROM'] ?? 0); run < RUNS; run++) {
    const seed = SEED * 1_000 + run;
    const history = await History.start(seed, seen);
    try {
      for (let step = 0; step < STEPS; step++) {
        await history.step();
        await history.check();
      }
      await history.end();
      history.count('over');
    } catch (error) {
      const log = history.log.slice(-30).join('; ');
      failures.push(`seed ${seed}: ${(error as Error).stack}\n  ${log}`);
    }
    await history.cluster.close();
  }
  if (process.env['RESTORES_SHOW']) console.log(JSON.stringify(seen, null, 1));
  expect(failures).toEqual([]);
  expect(seen['over']).toBe(RUNS);
  // Otherwise this says little.
  for (const what of ['made', 'put back', 'disk put back']) {
    expect(seen[what], what).toBeGreaterThan(RUNS / 2);
  }
}, 3_600_000);
