/**
 * Everybody at once: customers, the services, and two operators who undo things and take that
 * back. Nobody may get in anybody's way for good, and in the end the books have to be right.
 */
import {
  adjust,
  assignSuspense,
  bookAsPayout,
  bookedElsewhere,
  type Customer,
  checkInvariants,
  type Database,
  failWithdrawal,
  getBookedEvent,
  getCursor,
  getWithdrawal,
  LedgerError,
  listBookings,
  listLosses,
  listSuspense,
  listUnexpectedOutflows,
  type PoolEvent,
  pgCode,
  reinstateEvent,
  requestWithdrawal,
  resumeWithdrawals,
  rewindCursor,
  transfer,
  voidEvent,
} from '@muxledger/core';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, ingestor, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, Books } from '../helpers/fixtures.js';
import { waited } from '../helpers/two-rpcs.js';

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
});
afterAll(() => drop());

const SECONDS = Number(process.env['CROWD_SECONDS'] ?? 15);
const TTL = 10;
/** Otherwise this says little. */
const NEEDED = ['transfer', 'payout', 'worker', 'lands', 'undo', 'reinstate'];

const n = (max: number) => Math.floor(Math.random() * max);
const pick = <T>(list: T[]): T | undefined => list[n(list.length)];

it('everybody at once', async () => {
  const b = await Books.create(db);
  const said = { reason: 'x', actor: 'cli:ops' };
  await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
  const customers: Customer[] = [];
  for (let i = 0; i < 6; i++) customers.push(await b.customer());
  const rpc = FakeRpc.of(b);
  const ingest = ingestor(as('ingestor'), b.tenant, rpc);
  const reconcile = reconciler(as('reconciler'), rpc, { catchUpMs: 200 });
  let onChain = 0n;
  rpc.balance = () => onChain;
  const happens = (e: PoolEvent) => {
    rpc.events.push(e);
    onChain += e.to === b.tenant.account ? e.amount : -e.amount;
    for (const nonce of e.spentNonces ?? []) rpc.spent.add(nonce);
    rpc.ledger = b.ledger;
  };
  const passes = (ledgers: number) => {
    b.ledger += ledgers;
    rpc.ledger = b.ledger;
  };
  let readThrough = 0;
  const read = async () => {
    await waited({ db, b }, '1 hour');
    await ingest.pollOnce();
    readThrough = (await getCursor(db, b.tenant.id, 'main')).ledgerSeq;
  };
  for (const c of customers) happens(b.event({ amount: 10_000n, toMuxedId: c.muxedId }));
  await read();

  const done = new Map<string, number>();
  const errors = new Map<string, number>();
  const logged = new Map<string, number>();
  const count = (map: Map<string, number>, what: string) => map.set(what, (map.get(what) ?? 0) + 1);
  const until = Date.now() + SECONDS * 1_000;
  // On a machine that is busy, a little longer.
  const enough = () => NEEDED.every((what) => (done.get(what) ?? 0) > 5);
  const goesOn = () => Date.now() < until || (!enough() && Date.now() < until + 120_000);
  // Operators are wrong only at times. Otherwise nothing would ever be proven, or paid.
  const wild = () => Math.floor((until - Date.now()) / 1_500) % 3 === 0;
  const loop = async (name: string, pause: number, work: () => Promise<unknown> | undefined) => {
    while (goesOn()) {
      try {
        const result = await work();
        if (result !== undefined) count(done, name);
      } catch (error) {
        // (A refusal is an answer.)
        if (!(error instanceof LedgerError)) {
          const { message } = error as Error;
          const shown = message.replace(/[0-9a-f-]{30,}/g, '…').replace(/\d+/g, 'N');
          count(errors, `${name}: ${pgCode(error) ?? ''} ${shown}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  };
  const ids = async (sql: string) =>
    (await db.query<{ id: string }>(sql, [b.tenant.id])).rows.map((r) => r.id);
  const open = (status: string) =>
    ids(`SELECT id FROM withdrawals WHERE tenant_id = $1 AND status = '${status}'`);
  const event = async (where: string) =>
    pick(
      (
        await db.query<{ event_id: string; direction: 'in' | 'out' }>(
          `SELECT event_id, direction FROM chain_events WHERE tenant_id = $1 AND ${where}`,
          [b.tenant.id],
        )
      ).rows,
    );
  const asset = b.asset.id;
  await Promise.all([
    loop('arrives', 40, async () => {
      // (As slow as the machine that this runs on.)
      if (rpc.ledger - readThrough > 10) return;
      if (n(10) < 3) return passes(1);
      const toMuxedId = n(5) > 0 ? pick(customers)!.muxedId : null;
      happens(b.event({ amount: BigInt(1 + n(50)), toMuxedId }));
      return true;
    }),
    loop('lands', 60, async () => {
      const id = pick(await open('submitted'));
      if (!id) return;
      const w = await getWithdrawal(db, b.tenant.id, id);
      if (rpc.spent.has(w.nonce)) return;
      happens(b.payoutEvent(w, w.nonce));
      return true;
    }),
    loop('is read', 15, async () => {
      await read();
      return true;
    }),
    loop('is compared', 30, () =>
      reconcile.reconcileTenant(b.tenant.id, n(2) === 0 ? null : new Set([asset])),
    ),
    ...[1, 2, 3].map(() =>
      loop('transfer', 5, () => {
        const [from, to] = [pick(customers)!.id, pick(customers)!.id];
        const move = { from, to, asset, amount: BigInt(1 + n(100)) };
        return as('api').tx((tx) => transfer(tx, b.tenant.id, move));
      }),
    ),
    ...[1, 2].map(() =>
      loop('payout', 20, () =>
        as('api').tx((tx) =>
          requestWithdrawal(tx, b.tenant.id, {
            customerId: pick(customers)!.id,
            asset,
            amount: BigInt(1 + n(200)),
            fee: BigInt(n(2)),
            destination: accountAddress(),
            idempotencyKey: `${Math.random()}`,
          }),
        ),
      ),
    ),
    ...[1, 2].map(() =>
      loop('worker', 20, async () => {
        const { worker } = payouts(as('withdrawals'), rpc, {
          authTtlLedgers: TTL,
          logger: {
            info: (_, message) => count(logged, message),
            warn: (_, message) => count(logged, message),
            error: (_, message) => count(logged, message),
          },
        });
        await worker.processOnce();
        return true;
      }),
    ),
    loop('resume', 50, async () => {
      const { withdrawalsPausedAt: since } = await b.tenantNow();
      if (!since) return;
      const options = { despiteMismatch: true, despiteShortfall: true };
      return db.tx((tx) => resumeWithdrawals(tx, b.tenant.id, 'cli:ops', since, options));
    }),
    loop('cancel', 40, async () => {
      const id = pick(await open('pending'));
      if (!id) return;
      const { nonce } = await getWithdrawal(db, b.tenant.id, id);
      const unmade = { unspentAt: rpc.ledger, signatureLedgers: TTL };
      if (rpc.spent.has(nonce)) return;
      const failure = { code: 'cancelled', message: 'x' };
      const result = await db.tx((tx) => failWithdrawal(tx, id, failure, unmade));
      return result === 'failed' ? true : undefined;
    }),
    ...[1, 2].map(() =>
      loop('undo', 30, async () => {
        if (!wild()) return;
        const e = await event(`status <> 'void'`);
        if (!e) return;
        const booked = await getBookedEvent(db, b.tenant.id, e.event_id, e.direction);
        const payout = booked?.withdrawalId;
        const madeIn =
          payout && (await bookedElsewhere(db, await getWithdrawal(db, b.tenant.id, payout)));
        const which = { eventId: e.event_id, direction: e.direction, madeIn: madeIn || null };
        return db.tx((tx) => voidEvent(tx, b.tenant.id, { ...which, ...said }));
      }),
    ),
    loop('reinstate', 25, async () => {
      const e = await event(`status = 'void' AND NOT void_lifted`);
      if (!e) return;
      const which = { eventId: e.event_id, direction: e.direction, ...said };
      return db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    }),
    loop('settle', 50, async () => {
      const [outflow] = await listUnexpectedOutflows(db, b.tenant.id, { limit: 1 });
      if (!outflow) return;
      const { eventId } = outflow;
      return db.tx((tx) => bookAsPayout(tx, b.tenant.id, { eventId, ...said }));
    }),
    loop('rewind', 100, async () => {
      const { rows } = await db.query<{ before: string | null }>(
        `SELECT min(ledger_seq) - 1 AS before FROM chain_events v
          WHERE tenant_id = $1 AND status = 'void' AND void_lifted AND ledger_seq <= $2
            AND NOT EXISTS (SELECT 1 FROM chain_events n
                             WHERE n.tenant_id = v.tenant_id AND n.event_id = v.event_id
                               AND n.direction = v.direction AND n.status <> 'void')`,
        [b.tenant.id, readThrough],
      );
      const before = Number(rows[0]!.before ?? 0);
      const to = wild() && n(5) === 0 ? 1_000 + n(Math.max(1, b.ledger - 1_010)) : before;
      if (to < 1_000) return;
      return db.tx((tx) => rewindCursor(tx, b.tenant.id, to, rpc.ledger));
    }),
    loop('assign', 50, async () => {
      const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
      if (!item) return;
      const assign = { id: item.id, customerId: pick(customers)!.id, actor: 'api_key:x' };
      return as('api').tx((tx) => assignSuspense(tx, b.tenant.id, assign));
    }),
    loop('adjust', 100, async () => {
      const lost = pick(await listLosses(db, b.tenant.id))?.eventId ?? 'nothing';
      const charge = { asset: 'USDC', from: pick(customers)!.id, to: 'suspense', amount: 1n };
      return db.tx((tx) => adjust(tx, b.tenant.id, { ...charge, ...said, for: lost }));
    }),
  ]);
  if (process.env['CROWD_SHOW']) {
    console.log(Object.fromEntries(done), Object.fromEntries(errors), 'at', b.ledger);
    console.log(Object.fromEntries(logged));
  }
  expect(await checkInvariants(db)).toEqual([]);

  // Both operators have gone, and somebody puts everything right.
  for (let round = 0; round < 6; round++) {
    const { rows } = await db.query<{ event_id: string; direction: 'in' | 'out' }>(
      'SELECT DISTINCT event_id, direction FROM chain_events WHERE tenant_id = $1',
      [b.tenant.id],
    );
    for (const { event_id: eventId, direction } of rows) {
      const [now] = await listBookings(db, b.tenant.id, eventId, direction);
      if (now!.status !== 'void') continue;
      const which = { eventId, direction, ...said };
      await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    }
    passes(TTL);
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, 1_000, rpc.ledger));
    for (let i = 0; i < 30; i++) await read();
    for (const { eventId } of await listUnexpectedOutflows(db, b.tenant.id, { limit: 100 })) {
      const which = { eventId, ...said };
      await db.tx((tx) => bookAsPayout(tx, b.tenant.id, which)).catch(() => {});
    }
  }
  expect((await reconcile.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'ok' });
  expect(await checkInvariants(db)).toEqual([]);
  // Every payout that was made is booked as that, and no other.
  const made = rpc.events.flatMap((e) => e.spentNonces ?? []).map(String);
  const { rows: confirmed } = await db.query<{ nonce: string }>(
    `SELECT nonce FROM withdrawals WHERE tenant_id = $1 AND status = 'confirmed'`,
    [b.tenant.id],
  );
  expect(confirmed.map((r) => r.nonce).sort()).toEqual(made.sort());

  expect(Object.fromEntries(errors)).toEqual({});
  for (const what of NEEDED) expect(done.get(what), what).toBeGreaterThan(5);
}, 300_000);
