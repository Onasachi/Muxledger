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
  customerBalances,
  Database,
  declareUnpaid,
  failWithdrawal,
  getCursor,
  getTenant,
  ledgerSink,
  MAX_APART,
  noticeLineage,
  PROVEN_WITHIN,
  requestWithdrawal,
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
import { FakeRpc, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books, contractId } from '../helpers/fixtures.js';
import {
  follows,
  happens,
  isHonestAgain,
  look as lookAt,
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
    expect(await noticeLineage(as(other), tip)).toBe(true);
    expect(await behind()).toEqual({ behind: String(tip), known: true });
    // Once it is known, nobody has to say it again.
    expect(await noticeLineage(as(liar), 0)).toBe(false);
    expect(await noticeLineage(as(other), tip + 1)).toBe(false);
    // Whoever does both, and has both roles, does it at once.
    await replaceDatabase();
    expect(await noticeLineage(db, tip + 5)).toBe(true);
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
      await noticeLineage(as(role), s.b.ledger);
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
      await noticeLineage(as(role), 4_000_000_000);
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
    expect(await noticeLineage(as('reconciler'), s.b.ledger - 48)).toBe(true);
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
