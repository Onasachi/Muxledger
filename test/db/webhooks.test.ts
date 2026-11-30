import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type Database,
  leaseOutbox,
  leaseWithdrawals,
  SecretBox,
  setWebhook,
} from '@muxledger/core';
import { WebhookDispatcher } from '@muxledger/webhooks';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { Metrics } from '../../apps/muxledger/src/metrics.js';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { Books } from '../helpers/fixtures.js';
import { eventually } from '../helpers/system.js';

const box = new SecretBox('11'.repeat(32));
const silent = { info() {}, warn() {}, error() {} };

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;
const servers: Server[] = [];
beforeEach(async () => {
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
});
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await drop();
});

/** A business whose endpoint answers, or accepts connections and then says nothing. */
async function business(answers: boolean) {
  let now = 0;
  let most = 0;
  const seen: string[] = [];
  const server = createServer(async (request, response) => {
    most = Math.max(most, ++now);
    request.socket.once('close', () => now--);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    seen.push(JSON.parse(Buffer.concat(chunks).toString()).id);
    if (answers) response.writeHead(204, { connection: 'close' }).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const books = await Books.create(db);
  await setWebhook(db, box, books.tenant.id, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
  });
  return { books, seen, most: () => most };
}

const pending = async (b: Books) =>
  Number(
    (
      await db.query<{ n: string }>(
        'SELECT count(*) AS n FROM outbox WHERE tenant_id = $1 AND delivered_at IS NULL',
        [b.tenant.id],
      )
    ).rows[0]!.n,
  );

const dispatcher = (options: { timeoutMs?: number } = {}) =>
  new WebhookDispatcher({
    db,
    box,
    logger: silent,
    policy: { allowHttp: true },
    concurrency: 12,
    concurrencyPerTenant: 4,
    ...options,
  });

describe('a tenant whose endpoint hangs', () => {
  it('does not delay the webhooks of others', async () => {
    const hung = await business(false);
    const fine = await business(true);
    for (let i = 0; i < 60; i++) await hung.books.deposit(null, 1n);

    const stop = new AbortController();
    const running = dispatcher({ timeoutMs: 8_000 }).run(stop.signal);
    await eventually(async () => hung.seen.length === 4, 'the hung tenant to use its share');

    const started = Date.now();
    for (let i = 0; i < 30; i++) await fine.books.deposit(null, 1n);
    await eventually(async () => (await pending(fine.books)) === 0, 'the others to be served');
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(fine.seen).toHaveLength(30);

    // It never had more than its share, and nothing of it was lost.
    expect(hung.most()).toBe(4);
    expect(await pending(hung.books)).toBe(60);
    stop.abort();
    await running;
  }, 30_000);
});

it('a tenant alone gets everything, once each', async () => {
  const b = await business(true);
  for (let i = 0; i < 50; i++) await b.books.deposit(null, 1n);
  while ((await pending(b.books)) > 0) await dispatcher().dispatchOnce();
  expect(b.seen).toHaveLength(50);
  expect(new Set(b.seen).size).toBe(50);
  expect(b.most()).toBeLessThanOrEqual(4);
});

it('several dispatchers share the work without repeating it', async () => {
  const b = await business(true);
  for (let i = 0; i < 80; i++) await b.books.deposit(null, 1n);
  const stop = new AbortController();
  const all = [1, 2, 3].map(() => dispatcher().run(stop.signal));
  await eventually(async () => (await pending(b.books)) === 0, 'delivery');
  stop.abort();
  await Promise.all(all);
  expect(b.seen).toHaveLength(80);
  expect(new Set(b.seen).size).toBe(80);
}, 30_000);

it('tenants take turns, whatever is in the queue', async () => {
  const busy = await business(true);
  const others = await Promise.all([1, 2, 3].map(() => business(true)));
  for (let i = 0; i < 40; i++) await busy.books.deposit(null, 1n);
  for (const { books } of others) await books.deposit(null, 1n);
  // Only four at a time, and the long queue was there first.
  const leased = await leaseOutbox(db, { limit: 4, leaseSeconds: 60, perTenant: 16 });
  expect(new Set(leased.map((e) => e.tenantId)).size).toBe(4);
  // Those that are under way count.
  for (const { books } of others) await books.deposit(null, 1n);
  const next = await leaseOutbox(db, { limit: 3, leaseSeconds: 60, perTenant: 16 });
  expect(next).toHaveLength(3);
  const more = await leaseOutbox(db, { limit: 3, leaseSeconds: 60, perTenant: 16 });
  expect(more).toHaveLength(3);
  const all = [...next, ...more].filter((e) => e.tenantId === busy.books.tenant.id);
  expect(all.length).toBeLessThanOrEqual(3);
});

it('payouts of tenants take turns, too', async () => {
  const [busy, calm] = [await business(true), await business(true)];
  for (const [{ books }, n] of [
    [busy, 30],
    [calm, 1],
  ] as const) {
    const c = await books.customer();
    await books.deposit(c, 100n);
    for (let i = 0; i < n; i++) await books.withdraw(c, 1n);
  }
  const leased = await leaseWithdrawals(db, { limit: 2, leaseSeconds: 60 });
  expect(new Set(leased.map((w) => w.tenantId))).toEqual(
    new Set([busy.books.tenant.id, calm.books.tenant.id]),
  );
  expect(await leaseWithdrawals(db, { limit: 10, leaseSeconds: 60 })).toHaveLength(10);
});

it('what is waiting for a business that has no webhook is late for nobody', async () => {
  const pending = async (role: RoleName, services: string[]) => {
    const text = await new Metrics(as(role), services).registry.metrics();
    return Number(/^muxledger_outbox_pending (\d+)$/m.exec(text)![1]);
  };
  const { books } = await business(true);
  const before = await pending('webhooks', ['webhooks']);
  const none = await Books.create(db);
  for (let i = 0; i < 3; i++) await none.deposit(null, 1n);
  expect(await pending('webhooks', ['webhooks'])).toBe(before);
  await books.deposit(null, 1n);
  for (const role of ['api', 'ingestor', 'withdrawals', 'reconciler', 'webhooks'] as const) {
    expect(await pending(role, [role]), role).toBe(before + 1);
  }
  expect(await pending('app', [])).toBe(before + 1);
});

describe('whoever took over a service', () => {
  it.each([
    ['ingestor', 'deposit.credited'],
    ['api', 'deposit.credited'],
    ['withdrawals', 'withdrawal.failed'],
    ['reconciler', 'reconciliation.mismatch'],
  ] as const)('cannot stop what others are told, as the %s', async (role, type) => {
    const [a, other] = [await business(true), await business(true)];
    const report = (more: Record<string, string>) =>
      as(role).query(
        `INSERT INTO outbox (tenant_id, event_type, payload${Object.keys(more)
          .map((name) => `, ${name}`)
          .join('')})
         VALUES ($1, $2, '{}'${Object.values(more)
           .map((value) => `, '${value}'`)
           .join('')})`,
        [a.books.tenant.id, type],
      );
    const tries: Record<string, string>[] = [
      { created_at: 'infinity' },
      { next_try_at: '2020-01-01' },
      { attempts: '2147483647' },
    ];
    for (const more of tries) {
      await expect(report(more), JSON.stringify(more)).rejects.toThrow('permission denied');
    }
    for (let i = 0; i < 20; i++) await report({});
    for (let i = 0; i < 10; i++) await other.books.deposit(null, 1n);
    const own = dispatcher();
    for (let i = 0; i < 20; i++) await own.dispatchOnce();
    expect(other.seen).toHaveLength(10);
  });

  it.each(['webhooks', 'api'] as const)(
    'cannot stop those of a business for good (%s)',
    async (role) => {
      const { books, seen } = await business(true);
      for (let i = 0; i < 40; i++) await books.deposit(null, 1n);
      await db.query('UPDATE outbox SET delivered_at = now()');
      const set = (sql: string) => as(role).query(`UPDATE outbox SET ${sql}`);
      for (const sql of [
        `lease_until = '9998-12-31'`,
        `next_try_at = now() + interval '3 hours'`,
        `lease_until = now() + interval '16 minutes'`,
      ]) {
        await expect(set(sql), sql).rejects.toThrow(
          role === 'api' ? 'can be sent again from here, and no more' : 'put off for that long',
        );
      }
      if (role === 'api') {
        // Nor that they were delivered, or given up on.
        for (const sql of [
          'delivered_at = now()',
          'delivered_at = NULL, failed_at = now()',
          'delivered_at = NULL, attempts = 1',
          `delivered_at = NULL, next_try_at = now() + interval '1 minute'`,
          'delivered_at = NULL, first_try_at = now()',
          'delivered_at = NULL, last_status = 200',
          `delivered_at = NULL, last_error = 'x'`,
        ]) {
          await expect(set(sql), sql).rejects.toThrow('can be sent again from here, and no more');
        }
        return;
      }
      // What was delivered takes nobody's turn, whoever says that it is being delivered.
      await set(`lease_until = now() + interval '14 minutes'`);
      await books.deposit(null, 5n);
      await dispatcher().dispatchOnce();
      expect(seen).toHaveLength(1);
      // What was put off before that was refused is as it is.
      await db.query(`UPDATE outbox SET next_try_at = '9998-01-01' WHERE delivered_at IS NOT NULL`);
      await set('attempts = 1');
    },
  );

  it('cannot leave webhooks that are never due, or that fail whoever takes them', async () => {
    const { books, seen } = await business(true);
    for (let i = 0; i < 3; i++) await books.deposit(null, 1n);
    const set = (sql: string) => as('webhooks').query(`UPDATE outbox SET ${sql}`);
    for (const sql of [
      `next_try_at = 'infinity'`,
      `lease_until = 'infinity'`,
      `first_try_at = '-infinity'`,
      `next_try_at = '200000-01-01'`,
    ]) {
      await expect(set(sql), sql).rejects.toThrow(/outbox_sane|put off/);
    }
    await set('attempts = 2147483647');
    await dispatcher().dispatchOnce();
    expect(seen).toHaveLength(3);
  });
});
