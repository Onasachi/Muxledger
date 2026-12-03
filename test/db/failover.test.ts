/**
 * A database that has forgotten something: a replica that took over, or a backup. What it
 * forgot may be a signature, and whatever it was signed for may have happened, or may yet.
 */
import {
  beginAttempt,
  bookAsPayout,
  type Customer,
  checkInvariants,
  createAsset,
  createTenant,
  customerBalances,
  Database,
  declareUnpaid,
  failWithdrawal,
  getCursor,
  getTenant,
  ledgerSink,
  liveAttempt,
  MAX_APART,
  nonceKeyOf,
  noticeGap,
  PROVEN_WITHIN,
  pooled,
  requestWithdrawal,
  restoreCustomer,
  rewindCursor,
  spentElsewhere,
  voidEvent,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { formatEventId, RpcEventSource } from '@muxledger/stellar';
import { Account, MuxedAccount } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, ingestor, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books, contractId } from '../helpers/fixtures.js';
import {
  availableOf,
  follows,
  happens,
  isHonestAgain,
  look as lookAt,
  notRead,
  passes,
  saysOf,
  scene as twoRpcs,
  verdict,
  waited,
} from '../helpers/two-rpcs.js';

let db: Database;
let owner: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, owner, as, drop } = await createDatabase(inject('databaseUrl')));
  await owner.query(`INSERT INTO deployment (network_passphrase) VALUES ('test')`);
});
beforeEach(() => db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`));
afterEach(async () => {
  expect(await checkInvariants(db)).toEqual([]);
});
afterAll(() => drop());

const TTL = 60;
const LAG = MAX_APART;

/** A payout of 600 that was requested and proven. This is the last that the replica has heard. */
async function scene() {
  const b = await Books.create(db);
  const c = await b.customer();
  await b.deposit(c, 1_000n);
  const w = await b.withdraw(c, 600n);
  await b.reconcile();
  const rpc = FakeRpc.of(b);
  rpc.ledger = b.ledger;
  rpc.balance = () => 1_000n;
  return { b, c, w, rpc };
}
type Scene = Awaited<ReturnType<typeof scene>>;

/** The worker looks at it, with the rights that it has. */
async function look({ rpc, w }: Scene) {
  await db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [w.id]);
  const { worker, signed } = payouts(as('withdrawals'), rpc, { authTtlLedgers: TTL });
  await worker.processOnce();
  return signed;
}

const statusOf = async ({ b, w }: Scene) => (await b.reload(w)).status;
const available = async (b: Books, c: Customer) =>
  (await customerBalances(db, b.tenant.id, c.id))[0]!.available;

/** Ingestion gets to the tip of the chain. */
async function catchUp({ b, rpc }: Scene, ledger = rpc.ledger) {
  b.ledger = ledger;
  rpc.ledger = ledger;
  await b.ingest(
    rpc.events.filter((e) => e.ledger <= ledger),
    ledger,
  );
}

/** The reconciler compares, with the rights that it has. */
const compares = ({ b, rpc }: Scene) =>
  reconciler(as('reconciler'), rpc).reconcileTenant(b.tenant.id);

/** Ledgers close one after the other, and ingestion and the reconciler keep up with them. */
async function follow(s: Scene, ledger: number) {
  while (s.b.ledger < ledger) await catchUp(s, Math.min(ledger, s.b.ledger + 20));
  await s.b.reconcile();
}

/** The primary had signed it. It landed, and then the primary died with its last seconds. */
function landed({ b, rpc, w }: Scene, after = 8): void {
  rpc.events.push(b.payoutEvent(w, w.nonce, { ledger: b.ledger + after }));
  rpc.ledger = b.ledger - 1 + after;
  b.ledger -= 1;
  rpc.spent.add(w.nonce);
  rpc.balance = () => 400n;
}

const refusals: [string, (rpc: FakeRpc) => void, string][] = [
  [
    'the rolling limit was used up by this very payout',
    (rpc) => {
      rpc.limits.perWindow = 1_000n;
      rpc.limits.spent = 600n;
    },
    'window_limit_exceeded',
  ],
  [
    'the recipient closed the trustline as soon as they were paid',
    (rpc) => {
      rpc.transferError = 'HostError: Error(Contract, #13)';
    },
    'destination_no_trustline',
  ],
  [
    'the recipient can hold it once, but not twice',
    (rpc) => {
      rpc.transferError = 'HostError: Error(Contract, #12)';
    },
    'destination_limit',
  ],
];

describe('a payout that was made', () => {
  it.each(refusals)('is not refunded, although %s', async (_, refuse) => {
    const s = await scene();
    landed(s);
    refuse(s.rpc);
    // Ingestion is a little behind, which is allowed. The worker happens to be faster.
    expect(await look(s)).toEqual([]);
    expect(await statusOf(s)).toBe('pending');
    await catchUp(s);
    expect(await statusOf(s)).toBe('confirmed');
    expect(await available(s.b, s.c)).toBe(400n);
    expect((await getTenant(db, s.b.tenant.id)).withdrawalsPausedAt).toBeNull();
  });

  it('is not refunded if an RPC hides it, and somebody is told', async () => {
    const s = await scene();
    landed(s);
    const [payout] = s.rpc.events;
    s.rpc.transferError = 'HostError: Error(Contract, #13)';
    s.rpc.events = [];
    await catchUp(s);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    expect((await s.b.outbox()).at(-1)).toMatchObject({
      type: 'outflow.unexpected',
      data: { kind: 'unreported', withdrawal_id: s.w.id, withdrawals_paused: true },
    });
    // Another RPC has it.
    await s.b.ingest([payout!]);
    expect(await statusOf(s)).toBe('confirmed');
  });

  it('is not taken for another one of the same transaction, which is read first', async () => {
    const s = await scene();
    const { b, w, rpc } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    // Somebody landed it together with a payout that this database does not know.
    const ledger = b.ledger + 1;
    const unknown = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 5n,
      ledger,
      id: formatEventId({ ledger, tx: 1, op: 0, event: 0 }),
      spentNonces: [777n, w.nonce],
    });
    const paid = {
      ...unknown,
      to: w.destinationBase,
      amount: 600n,
      eventIndex: 1,
      id: formatEventId({ ledger, tx: 1, op: 0, event: 1 }),
    };
    b.ledger = ledger;
    rpc.ledger = ledger + 2;
    rpc.events.push(unknown, paid);
    rpc.spent.add(w.nonce);
    const sink = ledgerSink(db, b.tenant.id);
    let commits = 0;
    const ingestor = new Ingestor({
      source: new RpcEventSource({ rpc: rpc.client }),
      batchSize: 1,
      sink: {
        target: () => sink.target(),
        async commit(batch) {
          const ok = await sink.commit(batch);
          commits += 1;
          if (commits === 1) await look(s);
          return ok;
        },
      },
    });
    await ingestor.pollOnce();
    expect(commits).toBeGreaterThan(1);
    expect(await statusOf(s)).toBe('confirmed');
    expect(await available(b, s.c)).toBe(400n);
  });

  it('fails if its nonce was spent on something else, and not only according to one RPC', async () => {
    const s = await scene();
    const { b, w, rpc } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    rpc.events.push(b.payoutEvent(w, w.nonce, { amount: 599n }));
    rpc.spent.add(w.nonce);
    await catchUp(s, b.ledger);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await b.compared();
    await look(s);
    expect(await b.reload(w)).toMatchObject({ status: 'failed', errorCode: 'already_paid' });
  });

  it('does not fail if what its nonce was spent on is the payout', async () => {
    const s = await scene();
    const { b, rpc } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    // It is requested again at the moment at which what had been lost is read.
    const w = await db.tx(async (tx) => {
      const again = await requestWithdrawal(tx, b.tenant.id, {
        customerId: s.c.id,
        asset: b.asset.id,
        amount: 50n,
        destination: accountAddress(),
        idempotencyKey: 'lost',
      });
      const event = b.payoutEvent(again, again.nonce);
      rpc.events.push(event);
      expect(await b.ingest([event])).toEqual(['unexpected']);
      return again;
    });
    rpc.spent.add(w.nonce);
    rpc.ledger = b.ledger;
    await b.reconcile();
    await db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`);
    const mine = { ...s, w };
    expect(await look(mine)).toEqual([]);
    expect(await statusOf(mine)).toBe('pending');
    const { id: eventId } = rpc.events.at(-1)!;
    expect(await spentElsewhere(db, w)).toEqual({ fits: eventId });
    expect(await b.fail(w)).toBe('unproven');
    expect(
      await db.tx((tx) => failWithdrawal(tx, w.id, { code: 'x', message: 'x' }, 'spent_elsewhere')),
    ).toBe('unproven');

    // What was booked as something else is booked as what it is.
    const settle = () =>
      db.tx((tx) => bookAsPayout(tx, b.tenant.id, { eventId, reason: 'x', actor: 'cli:ops' }));
    expect(await settle()).toBe(w.id);
    expect(await statusOf(mine)).toBe('confirmed');
    expect(await available(b, s.c)).toBe(350n);
    await expect(settle()).rejects.toThrow('booked as settled');
    expect(await b.ingest([rpc.events.at(-1)!])).toEqual(['duplicate']);
    expect(await b.outbox()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'outflow.unexpected' }),
        expect.objectContaining({ type: 'event.voided' }),
        expect.objectContaining({ type: 'withdrawal.confirmed' }),
      ]),
    );
  });
});

describe('a signature that was forgotten', () => {
  const refuse = (rpc: FakeRpc) => {
    rpc.transferError = 'HostError: Error(Contract, #13)';
  };
  /** Another cluster, or another timeline. */
  const replaceDatabase = () =>
    owner.query(
      `UPDATE deployment SET lineage = 'another/00000001', lineage_signed = 'another/00000001'`,
    );

  it('is waited for, after a replica has taken over', async () => {
    const s = await scene();
    refuse(s.rpc);
    await replaceDatabase();
    const noticed = s.rpc.ledger;
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await compares(s);
    const { rows } = await db.query<{ detail: object }>(
      `SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'database.replaced'`,
      [s.b.tenant.id],
    );
    const noticing = { before: 'another/00000001', ledger: noticed };
    expect(rows).toEqual([
      {
        detail: expect.objectContaining({ ...noticing, noticed_by: 'muxledger_withdrawals' }),
      },
      { detail: expect.objectContaining({ ...noticing, noticed_by: 'muxledger_reconciler' }) },
    ]);
    for (const later of [1, TTL, TTL + LAG - 1]) {
      await follow(s, noticed + later);
      await look(s);
      expect(await statusOf(s)).toBe('pending');
    }
    // It lands in the last ledger in which it can.
    landed(s, 1);
    await catchUp(s);
    expect(s.rpc.ledger).toBe(noticed + TTL + LAG);
    expect(await statusOf(s)).toBe('confirmed');
  });

  it('cannot be valid any more after a while', async () => {
    const s = await scene();
    refuse(s.rpc);
    await replaceDatabase();
    const noticed = s.rpc.ledger;
    await look(s);
    await compares(s);
    await follow(s, noticed + TTL + LAG - 1);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + TTL + LAG);
    await look(s);
    expect(await s.b.reload(s.w)).toMatchObject({
      status: 'failed',
      errorCode: 'destination_no_trustline',
    });
    expect(await available(s.b, s.c)).toBe(1_000n);
  });

  it('is waited for as long as the longest that this database knows of', async () => {
    const s = await scene();
    // Signed when signatures lived longer.
    const before = await s.b.withdraw(s.c, 1n);
    await s.b.attempt(before, 200);
    refuse(s.rpc);
    await replaceDatabase();
    const noticed = s.rpc.ledger;
    await look(s);
    await compares(s);
    await follow(s, noticed + 199 + LAG);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + 200 + LAG);
    await look(s);
    expect(await statusOf(s)).toBe('failed');
  });

  it('is waited for, after ingestion was far behind: that may be an old backup', async () => {
    const s = await scene();
    refuse(s.rpc);
    const noticed = s.rpc.ledger + 1_000;
    await catchUp(s, noticed);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + TTL + LAG - 1);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + TTL + LAG);
    await look(s);
    expect(await statusOf(s)).toBe('failed');
  });

  it.each([
    ['withdrawals', 'reconciler'],
    ['reconciler', 'withdrawals'],
  ] as const)('is not for the %s alone to date', async (liar, other) => {
    const s = await scene();
    await replaceDatabase();
    const behind = async () => {
      const { rows } = await db.query<{ behind: string | null; known: boolean }>(
        `SELECT behind_ledger AS behind, lineage_is_known() AS known FROM ingest_cursor
          WHERE tenant_id = $1 AND stream = 'main'`,
        [s.b.tenant.id],
      );
      return rows[0]!;
    };
    const tip = s.rpc.ledger + 1_000;
    for (let i = 0; i < 2; i++) await as(liar).query('SELECT notice_lineage(0)');
    expect(await behind()).toMatchObject({ known: false });
    expect((await noticeGap(as(other), tip)).replaced).toBe(true);
    expect(await behind()).toEqual({ behind: String(tip), known: true });
    // Once it is known, nobody has to say it again.
    expect((await noticeGap(as(liar), 0)).replaced).toBe(false);
    expect((await noticeGap(as(other), tip + 1)).replaced).toBe(false);
    // Whoever does both, and has both roles, does it at once.
    await replaceDatabase();
    expect((await noticeGap(db, tip + 5)).replaced).toBe(true);
    expect(await behind()).toEqual({ behind: String(tip + 5), known: true });
  });

  it('is not dated by an RPC that stands still', async () => {
    const s = await scene();
    await replaceDatabase();
    await as('withdrawals').query('SELECT notice_lineage($1)', [s.rpc.ledger]);
    const known = async () =>
      (await db.query<{ known: boolean }>('SELECT lineage_is_known() AS known')).rows[0]!.known;
    s.rpc.ageMs = 600_000;
    await compares(s);
    expect(await known()).toBe(false);
    s.rpc.ageMs = 1_000;
    await compares(s);
    expect(await known()).toBe(true);
  });

  it('is nothing that a service could talk this database out of', async () => {
    for (const role of ['api', 'ingestor', 'webhooks'] as const) {
      await expect(as(role).query('SELECT notice_lineage(5)'), role).rejects.toThrow(
        'permission denied',
      );
    }
    for (const role of ['api', 'ingestor', 'withdrawals', 'reconciler', 'webhooks'] as const) {
      await expect(
        as(role).query(`UPDATE deployment SET lineage = current_lineage()`),
        role,
      ).rejects.toThrow('permission denied');
    }
  });
});

describe('a disk that was put back', () => {
  const readingOf = async (tenant: string) => {
    const { rows } = await db.query<{ behind: string | null; known: boolean }>(
      `SELECT behind_ledger AS behind, reading_is_known(tenant_id) AS known FROM ingest_cursor
        WHERE tenant_id = $1 AND stream = 'main'`,
      [tenant],
    );
    return rows[0]!;
  };

  /**
   * As it was 25 minutes ago. It is the same cluster, on the same timeline. Since then a payout was
   * signed, and whoever was to send it has kept that. The RPC that serves events goes on so slowly
   * that it is never far ahead of what was read. Another one is honest.
   */
  async function putBack() {
    const s = await twoRpcs(db);
    const { b, victim, honest, liar } = s;
    s.ingest = ingestor(as('ingestor'), b.tenant, liar);
    s.reconcile = reconciler(as('reconciler'), honest);
    const w = await b.withdraw(victim, 600n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    honest.ledger = b.ledger + 300;
    const signedUntil = honest.ledger + TTL;
    await notRead(s, '25 minutes');
    liar.transferError = 'HostError: Error(Contract, #13)';
    for (let n = 0; liar.ledger < honest.ledger; n++) {
      liar.ledger = Math.min(liar.ledger + 3, honest.ledger);
      await waited(s, '1 second');
      await s.ingest.pollOnce();
      if (n % 5 === 4) honest.ledger += 1;
    }
    b.ledger = honest.ledger;
    expect(b.ledger).toBeLessThan(signedUntil);
    // Nobody has been told how far the chain was.
    expect(await readingOf(b.tenant.id)).toEqual({ behind: null, known: false });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const looks = async () => {
      await lookAt(as('withdrawals'), s, w.id, { authTtlLedgers: TTL });
      return (await b.reload(w)).status;
    };
    return { s, w, looks };
  }

  it('gives nothing back that a forgotten signature can still make', async () => {
    const { s, w, looks } = await putBack();
    const { b, victim } = s;
    expect(await looks()).toBe('pending');
    expect(await readingOf(b.tenant.id)).toEqual({ behind: String(b.ledger), known: true });
    // It lands.
    happens(s, b.payoutEvent(w, w.nonce, { ledger: b.ledger + 1 }));
    await waited(s, '1 minute');
    await s.ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await availableOf(s, victim)).toBe(400n);
  });

  it('gives back what was not made, when nothing can be valid any more', async () => {
    const { s, looks, w } = await putBack();
    const { b, victim } = s;
    const noticed = b.ledger;
    expect(await looks()).toBe('pending');
    await follows(s, TTL + LAG - 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await looks()).toBe('pending');
    await follows(s, 1);
    expect(b.ledger).toBe(noticed + TTL + LAG);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await looks()).toBe('failed');
    expect((await b.reload(w)).errorCode).toBe('destination_no_trustline');
    expect(await availableOf(s, victim)).toBe(1_000n);
  });

  const ask = ({ rpc, w }: Scene, unspentAt = rpc.ledger) =>
    db.tx((tx) =>
      failWithdrawal(tx, w.id, { code: 'x', message: 'x' }, { unspentAt, signatureLedgers: TTL }),
    );

  it.each([
    ['withdrawals', 'reconciler'],
    ['reconciler', 'withdrawals'],
  ] as const)('is not for the %s alone to date', async (liar, other) => {
    const s = await scene();
    // (Of other tests.)
    await noticeGap(db, 0);
    await notRead({ db, b: s.b }, '3 minutes');
    await catchUp(s, s.rpc.ledger + 1);
    const nothing = { replaced: false, interrupted: false };
    const interrupted = { replaced: false, interrupted: true };
    expect(await noticeGap(as(liar), 0)).toEqual(interrupted);
    expect(await noticeGap(as(liar), 0)).toEqual(nothing);
    expect(await ask(s)).toBe('replaced');
    const tip = s.rpc.ledger + 10;
    expect(await noticeGap(as(other), tip)).toEqual(interrupted);
    expect(await readingOf(s.b.tenant.id)).toEqual({ behind: String(tip), known: true });
    expect(await ask(s)).toEqual({ until: tip + TTL + LAG });
    // Once it is known, nobody has to say it again.
    expect(await noticeGap(as(liar), tip + 5)).toEqual(nothing);
    expect(await noticeGap(as(other), tip + 5)).toEqual(nothing);
    // Whoever does both, and has both roles, does it at once.
    await notRead({ db, b: s.b }, '3 minutes');
    await catchUp(s, s.rpc.ledger + 1);
    expect(await noticeGap(db, tip + 7)).toEqual(interrupted);
    expect(await readingOf(s.b.tenant.id)).toEqual({ behind: String(tip + 7), known: true });
    // Nobody takes back what somebody else has said.
    await notRead({ db, b: s.b }, '3 minutes');
    await catchUp(s, s.rpc.ledger + 1);
    expect(await noticeGap(as(other), tip + 9)).toEqual(interrupted);
    expect(await noticeGap(as(liar), 0)).toEqual(interrupted);
    expect(await readingOf(s.b.tenant.id)).toEqual({ behind: String(tip + 9), known: true });
  });

  it('is dated by whoever serves events, whatever the others say', async () => {
    const s = await scene();
    await noticeGap(db, 0);
    await notRead({ db, b: s.b }, '3 minutes');
    await catchUp(s, s.rpc.ledger + 5);
    await noticeGap(as('withdrawals'), 0);
    await noticeGap(as('reconciler'), 0);
    expect(await readingOf(s.b.tenant.id)).toEqual({ behind: String(s.rpc.ledger), known: true });
    expect(await ask(s)).toEqual({ until: s.rpc.ledger + TTL + LAG });
  });

  it('is noticed in spite of whoever claims that the chain is somewhere else, and that is written down', async () => {
    const s = await scene();
    await noticeGap(db, 0);
    await notRead({ db, b: s.b }, '3 minutes');
    await catchUp(s, s.rpc.ledger + 1);
    await as('withdrawals').query('SELECT notice_reading($1)', [s.rpc.ledger + 60]);
    await as('reconciler').query('SELECT notice_reading($1)', [s.rpc.ledger + 1_000]);
    const { rows } = await db.query<{ actor: string; detail: object }>(
      `SELECT actor, detail FROM audit_log WHERE tenant_id = $1 AND action = 'reading.noticed'`,
      [s.b.tenant.id],
    );
    expect(rows).toEqual([
      {
        actor: 'system',
        detail: {
          ledger: s.rpc.ledger + 1_000,
          read_from: s.rpc.ledger,
          noticed_by: 'muxledger_reconciler',
        },
      },
    ]);
    // Whoever reads again says where it is.
    expect(await ask(s)).toEqual({ until: s.rpc.ledger + 1_000 + TTL + LAG });
    await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, s.rpc.ledger - 1, s.rpc.ledger));
    expect(await ask(s)).toEqual({ until: s.rpc.ledger + TTL + LAG });
  });

  it('keeps nobody from reading, or from sending what is signed', async () => {
    const s = await twoRpcs(db);
    const { b, victim, honest, liar } = s;
    await noticeGap(db, b.ledger);
    // Whoever asks when there is nothing to notice holds nothing.
    const client = await as('reconciler').pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT notice_reading(0)');
    await as('ingestor').tx(async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '2s'`);
      await tx.query(
        `UPDATE ingest_cursor SET polled_at = now() WHERE tenant_id = $1 AND stream = 'main'`,
        [b.tenant.id],
      );
    });
    await client.query('ROLLBACK');
    client.release();
    // Whoever is asked where the chain is does not answer.
    const w = await b.withdraw(victim, 600n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await lookAt(as('withdrawals'), s, w.id)).toBe(1);
    await notRead(s, '3 minutes');
    await s.ingest.pollOnce();
    await owner.query(
      `UPDATE withdrawal_attempts SET submitted_at = now() - interval '1 minute'
        WHERE withdrawal_id = $1`,
      [w.id],
    );
    await db.query(
      'UPDATE withdrawals SET next_attempt_at = now(), lease_until = NULL WHERE id = $1',
      [w.id],
    );
    const stop = new AbortController();
    const hangs = new Proxy(honest.client, {
      get: (target, name) =>
        name === 'getLatestLedger'
          ? (signal?: AbortSignal) =>
              new Promise((_, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('aborted')));
              })
          : Reflect.get(target, name),
    });
    const { worker, signed } = payouts(as('withdrawals'), liar, { proofRpc: hangs });
    const running = worker.run(stop.signal);
    const { submissions: before } = (await liveAttempt(db, w.id))!;
    for (let i = 0; i < 100 && signed.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(signed).toHaveLength(1);
    stop.abort();
    await running;
    expect((await liveAttempt(db, w.id))!.submissions).toBeGreaterThan(before);
    // As soon as it does, it is noticed.
    const again = new AbortController();
    const noticing = payouts(as('withdrawals'), liar, { proof: honest }).worker.run(again.signal);
    const due = async () =>
      (
        await db.query<{ due: boolean }>(
          `SELECT unnoticed_by_signer AS due FROM ingest_cursor
            WHERE tenant_id = $1 AND stream = 'main'`,
          [b.tenant.id],
        )
      ).rows[0]!.due;
    for (let i = 0; i < 100 && (await due()); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await due()).toBe(false);
    again.abort();
    await noticing;
    await noticeGap(db, b.ledger);
  });

  it('is noticed, if it is from before anything was read', async () => {
    await noticeGap(db, 0);
    // A business that was created yesterday, and has had nothing listed yet.
    const tenant = await db.tx((tx) =>
      createTenant(tx, { name: 'New', account: contractId(), startLedger: 900 }),
    );
    await owner.query(
      `UPDATE ingest_cursor SET advanced_at = now() - interval '1 day' WHERE tenant_id = $1`,
      [tenant.id],
    );
    await as('ingestor').query('UPDATE ingest_cursor SET polled_at = now() WHERE tenant_id = $1', [
      tenant.id,
    ]);
    expect((await readingOf(tenant.id)).known).toBe(false);
    await noticeGap(db, 950);
    expect(await readingOf(tenant.id)).toEqual({ behind: '950', known: true });
  });

  it('is not given up on, as long as nobody reads', async () => {
    const s = await scene();
    await notRead({ db, b: s.b }, '121 seconds');
    expect(await ask(s)).toBe('not_reading');
    await expect(
      as('withdrawals').query(`UPDATE withdrawals SET status = 'failed' WHERE id = $1`, [s.w.id]),
    ).rejects.toThrow('may have been made');
    // Nor by whoever has the role, when somebody does again.
    await catchUp(s, s.rpc.ledger + 1);
    await s.b.reconcile();
    await as('withdrawals').query('SELECT notice_reading(0)');
    expect(await ask(s)).toBe('replaced');
    await expect(
      as('withdrawals').query(`UPDATE withdrawals SET status = 'failed' WHERE id = $1`, [s.w.id]),
    ).rejects.toThrow('may have been made');
    await as('reconciler').query('SELECT notice_reading($1)', [s.rpc.ledger]);
    await follow(s, s.rpc.ledger + TTL + LAG);
    expect(await ask(s)).toBe('failed');
  });

  it('is not what a moment is in which nobody reads', async () => {
    const s = await scene();
    await notRead({ db, b: s.b }, '110 seconds');
    await catchUp(s, s.rpc.ledger + 1);
    await s.b.reconcile();
    expect(await readingOf(s.b.tenant.id)).toEqual({ behind: null, known: true });
    expect(await ask(s)).toBe('failed');
  });

  it('is noticed whatever the ingestor says, or the clock', async () => {
    const s = await scene();
    const { id } = s.b.tenant;
    const set = (sql: string) =>
      as('ingestor').query(`UPDATE ingest_cursor SET ${sql} WHERE tenant_id = $1`, [id]);
    const polled = async () =>
      (
        await db.query<{ later: boolean }>(
          `SELECT polled_at > clock_timestamp() AS later FROM ingest_cursor
            WHERE tenant_id = $1 AND stream = 'main'`,
          [id],
        )
      ).rows[0]!.later;
    // Ahead of time, so that nothing would be missing later.
    await set(`polled_at = now() + interval '1 hour'`);
    expect(await polled()).toBe(false);
    for (const said of ['polled_at = now()', `polled_at = now(), error = 'x'`]) {
      await noticeGap(db, 0);
      await notRead({ db, b: s.b }, '1 hour');
      // That something went wrong does not say that anything was read.
      await set(`error = 'x'`);
      expect((await readingOf(id)).known).toBe(false);
      await set(said);
      await noticeGap(as('withdrawals'), s.rpc.ledger);
      expect((await readingOf(id)).known, said).toBe(false);
    }
    for (const column of ['unnoticed_by_signer', 'unnoticed_by_comparer']) {
      for (const role of ['api', 'ingestor', 'withdrawals', 'reconciler', 'webhooks'] as const) {
        await expect(
          as(role).query(`UPDATE ingest_cursor SET ${column} = false`),
          role,
        ).rejects.toThrow('permission denied');
      }
    }
    // A clock was set back.
    await noticeGap(db, 0);
    expect((await readingOf(id)).known).toBe(true);
    await owner.query(
      `UPDATE ingest_cursor SET polled_at = now() + interval '1 hour' WHERE tenant_id = $1`,
      [id],
    );
    expect((await readingOf(id)).known).toBe(false);
    await catchUp(s, s.rpc.ledger + 1);
    expect((await readingOf(id)).known).toBe(false);
    await noticeGap(db, 0);
    expect((await readingOf(id)).known).toBe(true);
  });

  it('is nothing that a service could talk this database out of', async () => {
    for (const role of ['api', 'ingestor', 'webhooks'] as const) {
      await expect(as(role).query('SELECT notice_reading(5)'), role).rejects.toThrow(
        'permission denied',
      );
    }
  });

  it('is how a business starts that was there before', async () => {
    const { b } = await scene();
    await noticeGap(db, 0);
    const create = async (nonceKey?: Buffer) => {
      const tenant = await db.tx((tx) =>
        createTenant(tx, {
          name: 'Again',
          account: contractId(),
          startLedger: 500,
          ...(nonceKey && { nonceKey }),
        }),
      );
      expect(await readingOf(tenant.id)).toEqual({ behind: null, known: false });
      await as('ingestor').query(
        'UPDATE ingest_cursor SET polled_at = now() WHERE tenant_id = $1',
        [tenant.id],
      );
      return tenant;
    };
    for (const bytes of [0, 31, 33]) {
      await expect(create(Buffer.alloc(bytes, 7))).rejects.toThrow('a nonce key has 32 bytes');
    }
    const again = await create(Buffer.alloc(32, 7));
    expect((await readingOf(again.id)).known).toBe(false);
    expect((await noticeGap(as('reconciler'), 600)).interrupted).toBe(true);
    expect((await noticeGap(as('withdrawals'), 601)).interrupted).toBe(true);
    expect(await readingOf(again.id)).toEqual({ behind: '601', known: true });
    // It is about that one.
    expect((await readingOf(b.tenant.id)).behind).toBeNull();
    // Nothing that was signed for another one is for one that is new.
    const anew = await create();
    expect(await readingOf(anew.id)).toEqual({ behind: null, known: true });
    // That it has been read once is not taken back.
    await as('ingestor').query('UPDATE ingest_cursor SET polled_at = NULL WHERE tenant_id = $1', [
      anew.id,
    ]);
    expect((await readingOf(anew.id)).known).toBe(true);
  });
});

describe('a business that a database has lost', () => {
  it('is told the same by the same name, if it is created with the ID that it had', async () => {
    const told = async (from: Database) =>
      (
        await from.query<{ event_id: string; payload: { event_id: string; customer_id: string } }>(
          `SELECT event_id, payload FROM outbox WHERE event_type = 'deposit.credited' ORDER BY id`,
        )
      ).rows.map((r) => [r.event_id, r.payload.event_id, r.payload.customer_id]);
    const before = await createDatabase(inject('databaseUrl'));
    const after = await createDatabase(inject('databaseUrl'));
    const b = await Books.create(before.db);
    const customer = await b.customer('user_1');
    const deposit = await b.deposit(customer, 500n);
    const { key } = await nonceKeyOf(before.db, b.tenant.id);
    // The database that is left has never heard of them. The runbook:
    const tenant = await after.db.tx((tx) =>
      createTenant(tx, {
        name: 'Acme',
        account: b.tenant.account,
        startLedger: 5_000,
        id: b.tenant.id,
        nonceKey: key,
      }),
    );
    const asset = await after.db.tx((tx) =>
      createAsset(tx, {
        tenantId: tenant.id,
        contract: b.asset.contract,
        code: 'USDC',
        issuer: b.asset.issuer,
        decimals: 7,
        openingBalance: 0n,
        openingLedger: 1_000,
      }),
    );
    const again = new Books(after.db, pooled(await getTenant(after.db, tenant.id)), asset);
    again.ledger = b.ledger;
    expect(await again.ingest([deposit])).toEqual(['suspense']);
    await after.db.tx((tx) =>
      restoreCustomer(tx, tenant.id, {
        externalRef: 'user_1',
        address: customer.address,
        id: customer.id,
        actor: 'cli:ops',
      }),
    );
    expect(await told(after.db)).toEqual(await told(before.db));
    expect(await told(after.db)).toHaveLength(1);
    await before.drop();
    await after.drop();
  });
});

describe('a database that has forgotten nothing', () => {
  it.each(refusals)('lets a payout fail at once, when %s', async (_, refuse, code) => {
    const s = await scene();
    refuse(s.rpc);
    expect(await look(s)).toEqual([]);
    expect(await s.b.reload(s.w)).toMatchObject({ status: 'failed', errorCode: code });
  });

  it('does not wait for ingestion, which may wait for something else', async () => {
    const s = await scene();
    s.rpc.transferError = 'HostError: Error(Contract, #13)';
    s.rpc.ledger += 2;
    const started = Date.now();
    await look(s);
    expect(await statusOf(s)).toBe('failed');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('lets a payout fail only if the books were found right lately', async () => {
    const s = await scene();
    const { b, rpc } = s;
    const proven = b.ledger;
    rpc.transferError = 'HostError: Error(Contract, #13)';
    const ask = (unspentAt: number) =>
      db.tx((tx) =>
        failWithdrawal(
          tx,
          s.w.id,
          { code: 'x', message: 'x' },
          { unspentAt, signatureLedgers: TTL },
        ),
      );
    expect(await ask(proven + PROVEN_WITHIN + 1)).toBe('unproven');
    expect(await statusOf(s)).toBe('pending');
    expect(await ask(proven + PROVEN_WITHIN)).toBe('failed');
  });

  it('signs nothing while any RPC says that ingestion is behind', async () => {
    const s = await scene();
    const proof = FakeRpc.of(s.b);
    proof.ledger = s.b.ledger + 21;
    const process = async () => {
      await db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [s.w.id]);
      const { worker, signed } = payouts(as('withdrawals'), s.rpc, { proof });
      await worker.processOnce();
      return signed.length;
    };
    expect(await process()).toBe(0);
    proof.ledger = s.b.ledger + 20;
    expect(await process()).toBe(1);
  });

  it('has the same lineage whoever asks', async () => {
    const asked = new Set<string>();
    for (const role of ['app', 'withdrawals', 'webhooks'] as const) {
      const { rows } = await as(role).query<{ lineage: string }>(
        'SELECT current_lineage() AS lineage',
      );
      asked.add(rows[0]!.lineage);
    }
    expect([...asked]).toEqual([expect.stringMatching(/^\d+\/[0-9A-F]{8}\/\d+\/\d+$/)]);
  });
});

describe('a backup, or a replica, and an RPC that is wrong or behind', () => {
  /** A payout of 600 that was requested and proven, when the backup was taken. */
  async function followed() {
    const s = await twoRpcs(db);
    happens(s, s.b.event({ amount: 5_000n, toMuxedId: s.thief.muxedId }));
    await s.ingest.pollOnce();
    const w = await s.b.withdraw(s.victim, 600n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    return { ...s, w };
  }
  type Followed = Awaited<ReturnType<typeof followed>>;
  const replaceDatabase = () =>
    owner.query(
      `UPDATE deployment SET lineage = 'another/00000001', lineage_signed = 'another/00000001'`,
    );
  const sees = (s: Followed) => lookAt(as('withdrawals'), s, s.w.id, { authTtlLedgers: TTL });
  const status = async ({ b, w }: Followed) => (await b.reload(w)).status;
  const refuse = ({ liar }: Followed) => {
    liar.transferError = 'HostError: Error(Contract, #13)';
  };
  /** The database that was lost has paid it, so long ago that the chain has forgotten the nonce. */
  async function paidLongAgo(s: Followed) {
    const { b, w, honest } = s;
    const before = honest.balance;
    honest.events.push(b.payoutEvent(w, w.nonce));
    honest.balance = () => before() - w.amount;
    await replaceDatabase();
    passes(s, b.ledger + 2 * 17_280);
    await waited(s, '2 days');
    // The reconciler has looked when it started. Ingestion was behind.
    expect(await verdict(s)).toMatchObject({ status: 'lagging' });
    await s.ingest.pollOnce();
    expect((await getCursor(db, b.tenant.id, 'main')).ledgerSeq).toBe(honest.ledger);
  }

  it('does not pay again what the chain has forgotten, whoever is faster', async () => {
    const s = await followed();
    await paidLongAgo(s);
    expect(s.honest.spent.has(s.w.nonce)).toBe(false); // it would let this pass
    expect(await sees(s)).toBe(0);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    expect(await sees(s)).toBe(0);
  });

  it('does not refund it either', async () => {
    const s = await followed();
    refuse(s);
    await paidLongAgo(s);
    await sees(s);
    // So long is between two looks of the reconciler, too.
    for (let i = 0; i < 10; i++) {
      await follows(s, 15);
      await sees(s);
      expect(await status(s)).toBe('pending');
    }
    // Once it was read from an RPC that has it, it is what it was.
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    isHonestAgain(s);
    await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, 1_000, s.honest.ledger));
    await s.ingest.pollOnce();
    expect(await status(s)).toBe('confirmed');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('waits for what may be signed, although the second RPC was behind at that moment', async () => {
    const s = await followed();
    const start = s.b.ledger;
    await follows(s, 50);
    // Signed at the tip, by a primary that then died with its last seconds.
    const validUntil = s.b.ledger + TTL;
    await replaceDatabase();
    refuse(s);
    s.honest.ledger = start + 2;
    await sees(s);
    await verdict(s);
    s.honest.ledger = s.b.ledger;
    while (s.b.ledger + 10 < validUntil) {
      await follows(s, 10);
      await verdict(s);
      await sees(s);
      expect(await status(s), `ledger ${s.b.ledger}, valid until ${validUntil}`).toBe('pending');
    }
    await follows(s, 100);
    await verdict(s);
    await sees(s);
    expect(await status(s)).toBe('failed');
  });

  it('nor does a rewind shorten that', async () => {
    const s = await followed();
    const start = s.b.ledger;
    await follows(s, 50);
    const validUntil = s.b.ledger + TTL;
    await replaceDatabase();
    for (const role of ['reconciler', 'withdrawals'] as const) {
      await noticeGap(as(role), s.b.ledger);
    }
    // As far back as two healthy RPCs can be apart.
    await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, start, start + 2));
    refuse(s);
    while (s.b.ledger + 10 < validUntil) {
      await follows(s, 10);
      await verdict(s);
      await sees(s);
      expect(await status(s), `ledger ${s.b.ledger}, valid until ${validUntil}`).toBe('pending');
    }
  });

  it('does not wait for ledgers that nobody knows, if somebody says where the chain is', async () => {
    const s = await followed();
    await replaceDatabase();
    for (const role of ['reconciler', 'withdrawals'] as const) {
      await noticeGap(as(role), 4_000_000_000);
    }
    const behind = async () => {
      const { rows } = await db.query<{ behind_ledger: string }>(
        `SELECT behind_ledger FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main'`,
        [s.b.tenant.id],
      );
      return Number(rows[0]!.behind_ledger);
    };
    expect(await behind()).toBe(4_000_000_000);
    await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, s.b.ledger - 1));
    expect(await behind()).toBe(4_000_000_000);
    await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, s.b.ledger - 1, s.b.ledger));
    expect(await behind()).toBe(s.b.ledger);
  });

  it('knows how far anybody has seen the chain, when it notices', async () => {
    const s = await followed();
    await follows(s, 50);
    await replaceDatabase();
    expect((await noticeGap(as('reconciler'), s.b.ledger - 48)).replaced).toBe(true);
    const { rows } = await db.query<{ behind_ledger: string }>(
      `SELECT behind_ledger FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main'`,
      [s.b.tenant.id],
    );
    expect(Number(rows[0]!.behind_ledger)).toBe(s.b.ledger);
  });

  it('does not believe one RPC about the amount of a payout that it has forgotten', async () => {
    const s = await followed();
    const { b, w, liar, honest } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const payout = b.payoutEvent(w, w.nonce);
    happens(s, payout);
    saysOf(liar, payout, { amount: 599n });
    await s.ingest.pollOnce();
    for (let i = 0; i < 3; i++) {
      await sees(s);
      await verdict(s);
      expect(await status(s)).toBe('pending');
    }
    expect(honest.spent.has(w.nonce)).toBe(true);
    // Undone and read again, it is the payout.
    isHonestAgain(s);
    const which = { eventId: payout.id, direction: 'out', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => voidEvent(tx, b.tenant.id, which));
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, payout.ledger - 1, honest.ledger));
    await s.ingest.pollOnce();
    expect(await status(s)).toBe('confirmed');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('does not take another payout of the same transaction for this one', async () => {
    const s = await followed();
    const { b, w, honest, liar } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const token = contractId();
    const second = await db.tx((tx) =>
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
    // Both were signed by a database that was lost, and somebody had them land together. One RPC
    // leaves out the one that is known here.
    const paid = b.payoutEvent(w, w.nonce, { spentNonces: [w.nonce, 777n] });
    const other = {
      ...another(paid),
      token,
      asset: 'EURC:X',
      to: accountAddress(),
      amount: 5n,
    };
    happens(s, paid);
    for (const rpc of [honest, liar]) rpc.events.push(other);
    liar.events = liar.events.filter((e) => e.id !== paid.id);
    await waited(s, '1 hour');
    await s.ingest.pollOnce();
    // That of the other asset is compared, and is what it is.
    const euros = new FakeRpc(b.tenant.account, token);
    euros.events = honest.events;
    euros.ledger = b.ledger;
    euros.balance = () => 495n;
    expect(await reconciler(db, euros).reconcileAsset(second)).toMatchObject({ status: 'ok' });
    expect(await s.reconcile.reconcileAsset(b.asset)).toMatchObject({ status: 'mismatch' });
    expect(await spentElsewhere(db, w)).toBe('unproven');
    await sees(s);
    expect(await status(s)).toBe('pending');
    expect(
      await db.tx((tx) => failWithdrawal(tx, w.id, { code: 'x', message: 'x' }, 'spent_elsewhere')),
    ).toBe('unproven');
    liar.events = [...honest.events];
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, paid.ledger - 1, honest.ledger));
    await s.ingest.pollOnce();
    expect(await status(s)).toBe('confirmed');
  });

  it('gives up on what was asked for again with another ID, since the first one was paid', async () => {
    const s = await followed();
    const { b, victim } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const exchange = accountAddress();
    const to = (id: string) => new MuxedAccount(new Account(exchange, '0'), id).accountId();
    const again = await b.withdraw(victim, 300n, { destination: to('8') });
    happens(s, b.payoutEvent(again, again.nonce, { toMuxedId: 7n }));
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await spentElsewhere(db, again)).toEqual({ tx_hash: expect.any(String) });
    // Whatever else this database has forgotten.
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger + 1_000],
    );
    expect(await sees({ ...s, w: again })).toBe(0);
    expect(await b.reload(again)).toMatchObject({ status: 'failed', errorCode: 'already_paid' });
  });

  it('does not take somebody’s word that a signature was not used, if it was', async () => {
    const s = await followed();
    const { b, w } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    expect(await sees(s)).toBe(1);
    // It was, in something that was not recognised.
    const used = b.payoutEvent(await b.reload(w), w.nonce, { amount: 599n });
    happens(s, used);
    await s.ingest.pollOnce();
    await follows(s, TTL + 20);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const declare = async (despite: string[] = []) =>
      db.tx(async (tx) =>
        declareUnpaid(tx, await b.reload(w), {
          actor: 'cli:ops',
          reason: 'not on the explorer',
          despite,
        }),
      );
    expect(await declare()).toEqual({ spentIn: used.id });
    expect(await status(s)).toBe('submitted');
    // Unless they know what that was. It cannot be made any more, either way.
    expect(await declare([used.id])).toBe('done');
    expect(await status(s)).toBe('pending');
    expect(await sees(s)).toBe(0);
    expect(await b.reload(w)).toMatchObject({ status: 'failed', errorCode: 'already_paid' });
  });

  it('is committed for good before a signature is shown to anybody', async () => {
    const s = await followed();
    // A server that is set up to lose its last moments. (As the one that tests run on.)
    const { rows } = await db.query<{ now: string }>(
      `SELECT current_setting('synchronous_commit') AS now`,
    );
    expect(rows[0]!.now).toBe('off');
    let inside = '';
    await db.tx(async (tx) => {
      await beginAttempt(tx, {
        withdrawal: await s.b.reload(s.w),
        tip: s.b.ledger,
        signedLedger: s.b.ledger,
        expirationLedger: s.b.ledger + TTL,
        func: 'f',
        auth: 'a',
      });
      const set = await tx.query<{ now: string }>(
        `SELECT current_setting('synchronous_commit') AS now`,
      );
      inside = set.rows[0]!.now;
    });
    expect(inside).toBe('on');
    expect(await status(s)).toBe('submitted');
  });
});

describe('a restore into the same server', () => {
  it('is noticed as well: it is another database', async () => {
    const created = await createDatabase(inject('databaseUrl'));
    const name = new URL(created.url).pathname.slice(1);
    const copy = `${name}_copy`;
    const admin = async (sql: string) => {
      const client = new pg.Client({ connectionString: inject('databaseUrl') });
      await client.connect();
      await client.query(sql);
      await client.end();
    };
    await created.owner.query(`INSERT INTO deployment (network_passphrase) VALUES ('test')`);
    const known = (q: Database) =>
      q
        .query<{ known: boolean }>('SELECT lineage_is_known() AS known')
        .then(({ rows }) => rows[0]!.known);
    expect(await known(created.owner)).toBe(true);
    await Promise.all([created.db.close(), created.owner.close()]);
    await admin(`CREATE DATABASE ${copy} TEMPLATE ${name}`);
    const url = new URL(created.url);
    url.pathname = `/${copy}`;
    const restored = new Database(url.href);
    expect(await known(restored)).toBe(false);
    await restored.query(`SELECT notice_lineage(1)`);
    expect(await known(restored)).toBe(true);
    // Or the tables are dropped, and loaded again.
    await restored.query(`ALTER TABLE deployment RENAME TO deployment_before`);
    await restored.query(`CREATE TABLE deployment AS SELECT * FROM deployment_before`);
    expect(await known(restored)).toBe(false);
    await restored.close();
    await admin(`DROP DATABASE ${copy} WITH (FORCE)`);
    await admin(`DROP DATABASE ${name} WITH (FORCE)`);
  });
});
