/**
 * A database that has forgotten something: a replica that took over, or a backup. What it
 * forgot may be a signature, and whatever it was signed for may have happened, or may yet.
 */
import {
  type Customer,
  checkInvariants,
  customerBalances,
  type Database,
  getTenant,
  ledgerSink,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { formatEventId, RpcEventSource } from '@muxledger/stellar';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, payouts } from '../helpers/fake-rpc.js';
import { accountAddress, Books } from '../helpers/fixtures.js';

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
async function look({ rpc, w }: Scene, catchUpMs = 0) {
  await db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [w.id]);
  const { worker, signed } = payouts(as('withdrawals'), rpc, { catchUpMs, authTtlLedgers: TTL });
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

/** Ledgers close one after the other, and ingestion keeps up with them. */
async function follow(s: Scene, ledger: number) {
  while (s.b.ledger < ledger) await catchUp(s, Math.min(ledger, s.b.ledger + 20));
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

  it('fails if its nonce was spent on something else, once that ledger has been read', async () => {
    const s = await scene();
    const { b, w, rpc } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    rpc.events.push(b.payoutEvent(w, w.nonce, { amount: 599n }));
    rpc.spent.add(w.nonce);
    await catchUp(s, b.ledger);
    await look(s);
    expect(await b.reload(w)).toMatchObject({ status: 'failed', errorCode: 'already_paid' });
  });
});

describe('a signature that was forgotten', () => {
  const refuse = (rpc: FakeRpc) => {
    rpc.transferError = 'HostError: Error(Contract, #13)';
  };
  /** Another cluster, or another timeline. */
  const replaceDatabase = () => owner.query(`UPDATE deployment SET lineage = 'another/00000001'`);

  it('is waited for, after a replica has taken over', async () => {
    const s = await scene();
    refuse(s.rpc);
    await replaceDatabase();
    const noticed = s.rpc.ledger;
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    const { rows } = await db.query<{ detail: object }>(
      `SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'database.replaced'`,
      [s.b.tenant.id],
    );
    expect(rows).toEqual([
      { detail: expect.objectContaining({ before: 'another/00000001', ledger: noticed }) },
    ]);
    for (const later of [1, TTL - 1]) {
      await follow(s, noticed + later);
      await look(s);
      expect(await statusOf(s)).toBe('pending');
    }
    // It lands in the last ledger in which it can.
    landed(s, 1);
    await catchUp(s);
    expect(s.rpc.ledger).toBe(noticed + TTL);
    expect(await statusOf(s)).toBe('confirmed');
  });

  it('cannot be valid any more after a while', async () => {
    const s = await scene();
    refuse(s.rpc);
    await replaceDatabase();
    const noticed = s.rpc.ledger;
    await look(s);
    await follow(s, noticed + TTL - 1);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + TTL);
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
    await follow(s, noticed + 199);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + 200);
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
    await follow(s, noticed + TTL - 1);
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    await follow(s, noticed + TTL);
    await look(s);
    expect(await statusOf(s)).toBe('failed');
  });

  it('is nothing that a service could talk this database out of', async () => {
    for (const role of ['api', 'ingestor', 'reconciler', 'webhooks'] as const) {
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

  it('waits for ingestion to reach the ledger at which the chain was asked', async () => {
    const s = await scene();
    s.rpc.transferError = 'HostError: Error(Contract, #13)';
    s.rpc.ledger += 2;
    await look(s);
    expect(await statusOf(s)).toBe('pending');
    const looking = look(s, 5_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await catchUp(s);
    await looking;
    expect(await statusOf(s)).toBe('failed');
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
    expect([...asked]).toEqual([expect.stringMatching(/^\d+\/[0-9A-F]{8}$/)]);
  });
});
