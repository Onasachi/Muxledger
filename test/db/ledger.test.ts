import {
  accountId,
  adjust,
  advanceCursor,
  assetTotals,
  assignSuspense,
  attemptFate,
  authenticate,
  beginAttempt,
  bookEvent,
  booksDigest,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  countAttempts,
  createApiKey,
  createAsset,
  createCustomer,
  createTenant,
  customerBalances,
  customerEntries,
  type Database,
  declareUnpaid,
  extendLease,
  FEES,
  failWithdrawal,
  fittingOutflow,
  getCursor,
  idempotent,
  latestReconciliations,
  leaseOutbox,
  leaseWithdrawals,
  ledgerSink,
  ledgerTotalAt,
  listIgnored,
  listSuspense,
  listUnlisted,
  liveAttempt,
  markAttemptFailed,
  markDelivered,
  migrate,
  type PoolEvent,
  PROVEN_WITHIN,
  parseAmount,
  pauseWithdrawals,
  pinNetwork,
  post,
  ROLES,
  recordOutcome,
  recordReconciliation,
  redeliver,
  releaseWithdrawal,
  requestWithdrawal,
  resealWebhookSecrets,
  resolveAsset,
  restoreCustomer,
  resumeWithdrawals,
  revokeApiKey,
  rewindCursor,
  SecretBox,
  sendingStopped,
  setAssetEnabled,
  setCustomerStatus,
  setWebhook,
  type Tx,
  transfer,
  unlistedSink,
  updateTenant,
  uuid,
  webhookSecrets,
} from '@muxledger/core';
import {
  encodeMuxedContract,
  endOfLedgerCursor,
  formatEventId,
  parseAddress,
  parseEventId,
  payoutNonce,
  U64_MAX,
} from '@muxledger/stellar';
import { Account, MuxedAccount } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase, MIGRATIONS, type RoleName } from '../helpers/db.js';
import { FakeRpc, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books, contractId } from '../helpers/fixtures.js';

/** What services have. */
let db: Database;
/** What can do everything that Postgres allows. */
let owner: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ db, owner, as, drop } = await createDatabase(inject('databaseUrl')));
});
afterAll(() => drop());

// Whatever a test did, the books must still be sound.
afterEach(async () => {
  expect(await checkInvariants(db)).toEqual([]);
});

const balanceOf = async (b: Books, customerId: string) =>
  (await customerBalances(db, b.tenant.id, customerId)).find((x) => x.assetId === b.asset.id)!;
const totals = (b: Books) => assetTotals(db, b.tenant.id, b.asset.id);
const move = (b: Books, from: string, to: string, amount: bigint) =>
  db.tx((tx) => transfer(tx, b.tenant.id, { from, to, asset: b.asset.id, amount }));

describe('with many customers', () => {
  it('booking does not read the accounts of all of them', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    await b.reconcile(); // which does read all of them, the first time
    // Enough that the planner prefers an index, and that reading all of them shows.
    await owner.query(
      `WITH many AS (
         INSERT INTO customers (id, tenant_id, external_ref, muxed_id)
         SELECT gen_random_uuid(), $1, 'many_' || g, 10 + g
           FROM generate_series(1, 20000) g RETURNING id
       )
       INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind, customer_id)
       SELECT gen_random_uuid(), $1, $2, 'customer', id FROM many`,
      [b.tenant.id, b.asset.id],
    );
    await owner.query('ANALYZE ledger_accounts, customers');
    const other = await b.customer();
    const rowsRead = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100)); // statistics are not immediate
      const { rows } = await owner.query<{ n: string }>(
        `SELECT sum(seq_tup_read + idx_tup_fetch + idx_tup_read) AS n FROM pg_stat_user_tables t
           JOIN LATERAL (SELECT sum(idx_tup_read) AS idx_tup_read FROM pg_stat_user_indexes i
                          WHERE i.relid = t.relid) x ON true
          WHERE relname IN ('ledger_accounts', 'customers')`,
      );
      return Number(rows[0]!.n);
    };
    const before = await rowsRead();
    for (let i = 0; i < 10; i++) {
      await b.deposit(c, 1n);
      await b.deposit(other, 1n);
      await move(b, c.id, other.id, 1n);
      const w = await b.withdraw(c, 1n);
      await b.fail(w);
    }
    // A handful per operation, and not twenty thousand.
    expect((await rowsRead()) - before).toBeLessThan(20_000);
    // Their addresses are made up, so they cannot stay.
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE ledger_accounts DISABLE TRIGGER USER');
      await tx.query('ALTER TABLE customers DISABLE TRIGGER USER');
      const many = `SELECT id FROM customers WHERE tenant_id = $1 AND external_ref LIKE 'many_%'`;
      await tx.query(`DELETE FROM ledger_accounts WHERE customer_id IN (${many})`, [b.tenant.id]);
      await tx.query(`DELETE FROM customers WHERE id IN (${many})`, [b.tenant.id]);
      await tx.query('ALTER TABLE ledger_accounts ENABLE TRIGGER USER');
      await tx.query('ALTER TABLE customers ENABLE TRIGGER USER');
    });
  });
});

describe('migrations', () => {
  it('are idempotent and refuse edited files', async () => {
    expect((await migrate(owner, MIGRATIONS)).applied).toEqual([]);
    await owner.query(`UPDATE schema_migrations SET checksum = 'x'`);
    await expect(migrate(owner, MIGRATIONS)).rejects.toThrow('modified after it was applied');
    await owner.query('DELETE FROM schema_migrations');
  });

  it('pin the database to one network', async () => {
    await pinNetwork(owner, 'Net A');
    // Services look at it, and cannot change it.
    await pinNetwork(db, 'Net A');
    await expect(pinNetwork(db, 'Net B')).rejects.toThrow('belongs to "Net A"');
  });
});

describe('what the database itself refuses', () => {
  it('an unbalanced transaction', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    await expect(
      db.tx(async (tx) => {
        const account = await accountId(tx, {
          tenantId: b.tenant.id,
          assetId: b.asset.id,
          kind: 'customer',
          customerId: c.id,
        });
        await tx.query(
          `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason)
           VALUES ($1, gen_random_uuid(), $2, 5, 0, 'adjust')`,
          [b.tenant.id, account],
        );
      }),
    ).rejects.toThrow('unbalanced ledger transaction');
    expect((await balanceOf(b, c.id)).balance).toBe(100n);
  });

  it('legs that balance only across different assets', async () => {
    const b = await Books.create(db);
    const other = await Books.create(db);
    await expect(
      db.tx(async (tx) => {
        const x = await accountId(tx, {
          tenantId: b.tenant.id,
          assetId: b.asset.id,
          kind: 'suspense',
        });
        const second = await createAsset(tx, {
          tenantId: b.tenant.id,
          contract: contractId(),
          code: 'EURC',
          issuer: accountAddress(),
          decimals: 7,
          openingBalance: 0n,
          openingLedger: 1_000,
        });
        const y = await accountId(tx, {
          tenantId: b.tenant.id,
          assetId: second.id,
          kind: 'suspense',
        });
        await post(tx, {
          tenantId: b.tenant.id,
          reason: 'adjust',
          legs: [
            { account: x, amount: 5n },
            { account: y, amount: -5n },
          ],
        });
      }),
    ).rejects.toThrow('unbalanced ledger transaction');
    expect(other.asset.id).not.toBe(b.asset.id);
  });

  it('posting to another tenant account', async () => {
    const [a, b] = [await Books.create(db), await Books.create(db)];
    await expect(
      db.tx(async (tx) => {
        const foreign = await accountId(tx, {
          tenantId: b.tenant.id,
          assetId: b.asset.id,
          kind: 'suspense',
        });
        await post(tx, {
          tenantId: a.tenant.id,
          reason: 'adjust',
          legs: [
            { account: foreign, amount: 1n },
            { account: foreign, amount: -1n },
          ],
        });
      }),
    ).rejects.toThrow('does not belong to tenant');
  });

  it.each([
    ['editing an entry', 'UPDATE ledger_entries SET amount = amount + 1'],
    ['deleting an entry', 'DELETE FROM ledger_entries'],
    ['truncating entries', 'TRUNCATE ledger_entries'],
    ['setting a balance', 'UPDATE ledger_accounts SET balance = balance + 1'],
    ['setting a hold', `UPDATE ledger_accounts SET held = held + 1 WHERE kind = 'customer'`],
    ['deleting a withdrawal', 'DELETE FROM withdrawals'],
    ['editing the audit log', `UPDATE audit_log SET actor = 'x'`],
    ['raising a withdrawal amount', 'UPDATE withdrawals SET amount = amount + 1'],
    ['redirecting a withdrawal', `UPDATE withdrawals SET destination = 'x'`],
  ])('%s', async (_, sql) => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    await b.withdraw(c, 10n);
    await db.tx((tx) => pauseWithdrawals(tx, b.tenant.id, 'test', 'test'));
    await expect(owner.query(sql)).rejects.toMatchObject({ code: '23000' });
    // And for services that is not even the question.
    await expect(db.query(sql)).rejects.toMatchObject({
      code: expect.stringMatching(/^(23000|42501)$/),
    });
  });

  it('a second world account', async () => {
    const b = await Books.create(db);
    await expect(
      db.query(
        `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind) VALUES (gen_random_uuid(), $1, $2, 'world')`,
        [b.tenant.id, b.asset.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('reopening a finished withdrawal', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 10n);
    await b.fail(w);
    await expect(
      db.query(`UPDATE withdrawals SET status = 'pending', error_code = NULL WHERE id = $1`, [
        w.id,
      ]),
    ).rejects.toThrow('already failed');
  });
});

describe('the database', () => {
  /** A statement that the application would never send. */
  const refuses = (sql: string, values: unknown[] = [], message?: string | RegExp) =>
    expect(owner.query(sql, values), sql).rejects.toThrow(message);
  const world = async (b: Books) => accountOf(b, 'world');
  const accountOf = async (b: Books, kind: string) =>
    (
      await db.query<{ id: string; balance: string; held: string }>(
        'SELECT id, balance, held FROM ledger_accounts WHERE tenant_id = $1 AND kind = $2',
        [b.tenant.id, kind],
      )
    ).rows[0]!;

  it('does not move a balance for a row that is not inserted', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const before = await accountOf(b, 'customer');
    await db
      .query(
        `INSERT INTO ledger_entries (id, tenant_id, txn_id, account_id, amount, balance_after, reason)
       SELECT id, tenant_id, txn_id, account_id, amount, 0, reason FROM ledger_entries
        WHERE account_id = $1 ON CONFLICT DO NOTHING`,
        [before.id],
      )
      .catch(() => {});
    expect(await accountOf(b, 'customer')).toEqual(before);

    const w = await b.withdraw(c, 40n);
    const held = await accountOf(b, 'customer');
    await db.query(
      `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                                destination_base, amount, idem_key, nonce, status)
       SELECT id, tenant_id, customer_id, asset_id, account_id, destination, destination_base,
              amount, idem_key, nonce, 'pending' FROM withdrawals WHERE id = $1
       ON CONFLICT DO NOTHING`,
      [w.id],
    );
    expect(await accountOf(b, 'customer')).toEqual(held);
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
  });

  it('numbers entries in the order of their balances', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 1_000n);
    await b.deposit(y, 1_000n);
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        i % 2 ? move(b, x.id, y.id, 1n) : move(b, y.id, x.id, 2n),
      ),
    );
    const { rows } = await db.query<{ wrong: string }>(
      `SELECT count(*) AS wrong FROM (
         SELECT balance_after, sum(amount) OVER (PARTITION BY account_id ORDER BY id) AS running
           FROM ledger_entries WHERE tenant_id = $1) q
        WHERE balance_after <> running`,
      [b.tenant.id],
    );
    expect(rows[0]!.wrong).toBe('0');
  });

  it('lets only the chain move world', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const { id } = await world(b);
    const suspense = (await accountOf(b, 'suspense')).id;
    const posting = (reason: 'adjust' | 'deposit', ledgerSeq?: number) =>
      db.tx((tx) =>
        post(tx, {
          tenantId: b.tenant.id,
          reason,
          ...(ledgerSeq && { ledgerSeq }),
          legs: [
            { account: id, amount: -5n },
            { account: suspense, amount: 5n },
          ],
        }),
      );
    await expect(posting('adjust', b.ledger)).rejects.toThrow('world cannot be moved');
    await expect(posting('deposit')).rejects.toThrow('world cannot be moved');
  });

  it('knows what may become of a withdrawal', async () => {
    const b = await Books.create(db);
    const [c, other] = [await b.customer(), await b.customer()];
    await b.deposit(c, 100n);
    await b.deposit(other, 100n);
    const w = await b.withdraw(c, 40n);
    const set = (status: string, more = ''): [string, string[]] => [
      `UPDATE withdrawals SET status = '${status}'${more} WHERE id = $1`,
      [w.id],
    ];
    const paid = `, settled_ledger = ${b.ledger}, tx_hash = 'ab'`;
    await refuses(...set('submitted'), 'has no signature out');
    await refuses(...set('confirmed', paid), 'was not seen on the chain');
    const attempt = await b.attempt(w);
    await refuses(...set('failed', `, error_code = 'x'`), 'has a signature out');
    await refuses(...set('pending'), 'has a signature out');
    await refuses(...set('confirmed', paid), 'was not seen on the chain');
    // Not even with an event that is somebody else's.
    await refuses(
      'UPDATE withdrawals SET idem_key = $2 WHERE id = $1',
      [w.id, 'another'],
      'terms cannot change',
    );
    await refuses('UPDATE withdrawals SET destination_base = $2 WHERE id = $1', [w.id, 'G']);
    await refuses('DELETE FROM withdrawals WHERE id = $1', [w.id]);

    // Nor of a signature.
    for (const change of [
      'nonce = nonce + 1',
      'expiration_ledger = 1',
      `auth_xdr = 'x'`,
      'signed_ledger = 1',
    ]) {
      await refuses(`UPDATE withdrawal_attempts SET ${change} WHERE id = $1`, [attempt.id]);
    }
    await refuses(
      'DELETE FROM withdrawal_attempts WHERE id = $1',
      [attempt.id],
      'cannot be deleted',
    );
    await b.ingest([b.payoutEvent(w, w.nonce)]);
    await refuses(
      `UPDATE withdrawal_attempts SET state = 'live' WHERE id = $1`,
      [attempt.id],
      'already landed',
    );

    // Debiting one customer for another's payout.
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM ledger_accounts WHERE customer_id = $1',
      [other.id],
    );
    await refuses(
      `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                                destination_base, amount, idem_key, nonce, status)
       SELECT gen_random_uuid(), tenant_id, customer_id, asset_id, $2, destination,
              destination_base, amount, 'k2', nonce + 1, 'pending' FROM withdrawals WHERE id = $1`,
      [w.id, rows[0]!.id],
      'violates foreign key',
    );
  });

  it('keeps events what they were', async () => {
    const b = await Books.create(db);
    const [c, other] = [await b.customer(), await b.customer()];
    const event = await b.deposit(c, 100n);
    await b.deposit(null, 5n);
    const of = `WHERE tenant_id = '${b.tenant.id}' AND event_id = '${event.id}'`;
    for (const change of [
      'amount = amount + 1',
      'ledger_seq = 1',
      `tx_hash = 'x'`,
      `status = 'suspense'`,
      `status = 'ignored'`,
      `customer_id = '${other.id}'`,
      'to_muxed_id = 2',
      'resolved_at = now()',
      // Also when it is undone, and whoever owed something is who owes it.
      `status = 'void', customer_id = '${other.id}'`,
      `status = 'void', customer_id = NULL`,
      `status = 'void', resolved_at = now()`,
    ]) {
      await refuses(`UPDATE chain_events SET ${change} ${of}`);
    }
    await refuses(`DELETE FROM chain_events ${of}`, [], 'cannot be deleted');
    // Read again, it has to be the same.
    await expect(b.ingest([{ ...event, amount: 101n }])).rejects.toThrow('not what it was');
    await expect(b.ingest([{ ...event, txHash: 'cd' }])).rejects.toThrow('not what it was');
    await expect(b.ingest([{ ...event, toMuxedId: other.muxedId }])).rejects.toThrow('not what');
    await expect(b.ingest([{ ...event, type: 'mint' }])).rejects.toThrow('not what it was');
    await expect(b.ingest([{ ...event, from: accountAddress() }])).rejects.toThrow('not what');
    expect(await b.ingest([event])).toEqual(['duplicate']);
    const out = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 1n,
      spentNonces: [5n, 3n, 5n],
    });
    await b.ingest([out]);
    for (const spentNonces of [[], [3n], [3n, 5n, 7n], [4n, 5n]]) {
      await expect(b.ingest([{ ...out, spentNonces }])).rejects.toThrow('not what it was');
    }
    expect(await b.ingest([{ ...out, spentNonces: [3n, 5n] }])).toEqual(['duplicate']);
    // Of what was booked long ago it is not known.
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE chain_events DISABLE TRIGGER USER');
      await tx.query('UPDATE chain_events SET spent_nonces = NULL WHERE event_id = $1', [out.id]);
      await tx.query('ALTER TABLE chain_events ENABLE TRIGGER USER');
    });
    expect(await b.ingest([out])).toEqual(['duplicate']);
  });

  it('keeps who is who', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const n = c.muxedId + 1n;
    await refuses('UPDATE customers SET muxed_id = $2 WHERE id = $1', [c.id, n.toString()]);
    await refuses('UPDATE customers SET address_w = $2 WHERE id = $1', [c.id, 'W']);
    await refuses('UPDATE customers SET external_ref = $2 WHERE id = $1', [c.id, 'x']);
    await refuses('UPDATE assets SET contract_c = $2 WHERE id = $1', [b.asset.id, contractId()]);
    await refuses('UPDATE assets SET decimals = 2 WHERE id = $1', [b.asset.id]);
    await refuses('UPDATE tenants SET account_c = $2 WHERE id = $1', [b.tenant.id, contractId()]);
    await refuses(`UPDATE tenants SET nonce_key = '\\x00' WHERE id = $1`, [b.tenant.id]);
    for (const table of ['customers', 'assets', 'tenants', 'ingest_cursor', 'idempotency_keys']) {
      await refuses(`DELETE FROM ${table}`, [], 'cannot be deleted');
      await refuses(`TRUNCATE ${table} CASCADE`, []);
    }
  });

  it('does not let services do what they have no business doing', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 10n);
    const denied = async (role: RoleName, sql: string) =>
      expect(
        await as(role)
          .query(sql)
          .then(
            () => 'done',
            (e) => e.code,
          ),
        `${role}: ${sql}`,
      ).toBe('42501');
    const roles = Object.keys(ROLES) as RoleName[];
    const tables = (
      await owner.query<{ name: string }>(
        `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
      )
    ).rows.map((r) => r.name);
    expect(tables.length).toBeGreaterThanOrEqual(20);
    const pruned: Partial<Record<RoleName, string[]>> = {
      app: ['unlisted_tokens', 'ignored_events', 'access_requests'],
      ingestor: ['ignored_events'],
      // Challenges that ran out long ago.
      onboarding: ['sign_in_challenges'],
    };
    for (const role of roles) {
      for (const table of tables) {
        await denied(role, `TRUNCATE ${table}`);
        await denied(role, `ALTER TABLE ${table} DISABLE TRIGGER USER`);
        await denied(role, `DROP TABLE ${table}`);
        if (!pruned[role]?.includes(table)) await denied(role, `DELETE FROM ${table}`);
      }
      await denied(role, 'CREATE TABLE mine (id int)');
      await denied(role, 'CREATE FUNCTION mine() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$');
      await denied(role, 'SET session_replication_role = replica');
      await denied(role, `COPY outbox TO PROGRAM 'cat'`);
      await denied(role, 'UPDATE ledger_entries SET amount = 1');
      for (const column of ['balance = 0', 'held = 0', `head = ''`]) {
        await denied(role, `UPDATE ledger_accounts SET ${column}`);
      }
      await denied(role, `UPDATE deployment SET network_passphrase = 'x'`);
      await denied(role, `UPDATE schema_migrations SET checksum = 'x'`);
    }

    // Who has the operator's trust with what.
    const others = (...allowed: RoleName[]) => roles.filter((r) => !allowed.includes(r));
    for (const role of others('app', 'reconciler')) {
      // The proof that payouts wait for.
      await denied(role, 'UPDATE books_proofs SET ledger_seq = 999999');
      await denied(role, 'INSERT INTO books_proofs DEFAULT VALUES');
      await denied(role, 'INSERT INTO reconciliations DEFAULT VALUES');
    }
    for (const role of others('app')) {
      await denied(role, 'INSERT INTO api_keys DEFAULT VALUES');
      await denied(role, `UPDATE api_keys SET scopes = '{withdraw}'`);
      await denied(role, 'UPDATE api_keys SET revoked_at = NULL');
      // Onboarding makes businesses, without a pooled account: onboarding.test.ts says what else.
      if (role !== 'onboarding') await denied(role, 'INSERT INTO tenants DEFAULT VALUES');
      await denied(role, `UPDATE tenants SET webhook_url = 'https://evil.example/'`);
      await denied(role, `UPDATE tenants SET operator_key_ref = 'local:X'`);
      await denied(role, 'UPDATE tenants SET pause_on_alert = false');
      await denied(role, 'UPDATE assets SET enabled = true');
      await denied(role, 'INSERT INTO assets DEFAULT VALUES');
      await denied(role, `UPDATE withdrawals SET destination = 'G'`);
    }
    for (const role of others('app', 'ingestor')) {
      await denied(role, 'INSERT INTO chain_events DEFAULT VALUES');
      await denied(role, 'UPDATE ingest_cursor SET ledger_seq = 1');
    }
    for (const role of others('app', 'ingestor', 'withdrawals')) {
      await denied(role, 'INSERT INTO withdrawal_attempts DEFAULT VALUES');
      await denied(role, `UPDATE withdrawal_attempts SET state = 'dead'`);
    }
    for (const role of others('app', 'api')) {
      await denied(role, 'INSERT INTO withdrawals DEFAULT VALUES');
      await denied(role, 'INSERT INTO transfers DEFAULT VALUES');
      await denied(role, 'SELECT nonce_key FROM tenants');
      await denied(role, 'SELECT hash FROM api_keys');
    }
    for (const role of others('app', 'webhooks')) {
      await denied(role, 'SELECT webhook_secret FROM tenants');
    }
    for (const role of ['withdrawals', 'reconciler', 'webhooks'] as const) {
      await denied(role, 'INSERT INTO ledger_entries DEFAULT VALUES');
    }
    for (const table of ['ledger_entries', 'ledger_accounts', 'customers', 'withdrawals']) {
      await denied('webhooks', `SELECT 1 FROM ${table}`);
    }
    expect((await b.reload(w)).status).toBe('pending');
  });

  it('gets its secrets sealed again when the key is changed', async () => {
    const b = await Books.create(db);
    const [old, fresh] = ['33'.repeat(32), '44'.repeat(32)];
    await setWebhook(db, new SecretBox(old), b.tenant.id, { url: 'https://x.test/' });
    await setWebhook(db, new SecretBox(old), b.tenant.id, {});
    const before = await webhookSecrets(db, new SecretBox(old), b.tenant.id);
    expect(before.secrets).toHaveLength(2);
    // (Other tests have sealed theirs with other keys.)
    const others = await db.query<{ id: string; a: Buffer | null; b: Buffer | null }>(
      'SELECT id, webhook_secret AS a, webhook_secret_prev AS b FROM tenants WHERE id <> $1',
      [b.tenant.id],
    );
    await db.query(
      'UPDATE tenants SET webhook_secret = NULL, webhook_secret_prev = NULL WHERE id <> $1',
      [b.tenant.id],
    );
    expect(await resealWebhookSecrets(db, new SecretBox(`${fresh},${old}`))).toBe(1);
    expect(await webhookSecrets(db, new SecretBox(fresh), b.tenant.id)).toEqual(before);
    await expect(webhookSecrets(db, new SecretBox(old), b.tenant.id)).rejects.toThrow();
    for (const t of others.rows) {
      await db.query(
        'UPDATE tenants SET webhook_secret = $2, webhook_secret_prev = $3 WHERE id = $1',
        [t.id, t.a, t.b],
      );
    }
  });

  it('cannot attach what triggers do to tables of their own', async () => {
    const { rows: functions } = await owner.query<{ name: string }>(
      `SELECT proname AS name FROM pg_proc p
        WHERE pronamespace = 'public'::regnamespace AND prorettype = 'trigger'::regtype`,
    );
    expect(functions.length).toBeGreaterThan(15);
    await owner.query(`DO $$ BEGIN
      EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO muxledger_webhooks', current_database());
    END $$`);
    for (const { name } of functions) {
      const attach = as('webhooks').tx(async (tx) => {
        await tx.query(
          'CREATE TEMPORARY TABLE mine ON COMMIT DROP AS SELECT now() AS created_at WHERE false',
        );
        await tx.query(
          `CREATE TRIGGER mine AFTER INSERT ON mine FOR EACH ROW EXECUTE FUNCTION public.${name}()`,
        );
      });
      await expect(attach, name).rejects.toThrow('permission denied for function');
    }
  });

  it('is not fooled by temporary tables that look like its own', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    await expect(as('ingestor').query('CREATE TEMPORARY TABLE mine (id int)')).rejects.toThrow(
      'permission denied',
    );
    // Somebody may have been generous.
    await owner.query(`DO $$ BEGIN
      EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO muxledger_ingestor', current_database());
    END $$`);
    const before = await balanceOf(b, c.id);
    // Temporary tables are looked for first, also by what runs with the owner's rights.
    const shadow = (role: RoleName, table: string, like: string, then: string, values: unknown[]) =>
      as(role).tx(async (tx) => {
        await tx.query(`CREATE TEMPORARY TABLE ${table} ON COMMIT DROP AS ${like}`);
        await tx.query(then, values);
      });
    // A balance that does not move when an entry is added.
    await expect(
      shadow(
        'ingestor',
        'ledger_accounts',
        'SELECT * FROM public.ledger_accounts',
        `INSERT INTO public.ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason)
         SELECT tenant_id, gen_random_uuid(), id, 5, 0, 'adjust' FROM public.ledger_accounts
          WHERE customer_id = $1`,
        [c.id],
      ),
    ).rejects.toThrow();
    // A payout that was confirmed by an event which does not exist.
    await expect(
      shadow(
        'ingestor',
        'chain_events',
        `SELECT '${w.id}'::uuid AS withdrawal_id, '${b.tenant.id}'::uuid AS tenant_id, 'out' AS direction,
                'settled' AS status, '${b.asset.id}'::uuid AS asset_id, 40::numeric AS amount,
                5::bigint AS ledger_seq, 'fake' AS tx_hash`,
        `UPDATE public.withdrawals SET status = 'confirmed', settled_ledger = 5, tx_hash = 'fake'
          WHERE id = $1`,
        [w.id],
      ),
    ).rejects.toThrow('was not seen on the chain');
    expect(await balanceOf(b, c.id)).toEqual(before);
    expect((await b.reload(w)).status).toBe('pending');
    const { rows } = await owner.query<{ name: string }>(
      `SELECT proname AS name FROM pg_proc p
        WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
          AND NOT COALESCE(array_to_string(proconfig, ',') LIKE '%pg_catalog, public, pg_temp%', false)
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
    );
    expect(rows).toEqual([]);
  });

  it('lets the dispatcher do its work', async () => {
    const b = await Books.create(db);
    const box = new SecretBox('22'.repeat(32));
    const secret = await setWebhook(db, box, b.tenant.id, { url: 'https://x.test/' });
    await b.deposit(null, 1n);
    const leased = await leaseOutbox(as('webhooks'), { limit: 1_000, leaseSeconds: 60 });
    const [item] = leased.filter((e) => e.tenantId === b.tenant.id);
    expect((await webhookSecrets(as('webhooks'), box, b.tenant.id)).secrets).toHaveLength(1);
    expect(secret).toMatch(/^whsec_/);
    await markAttemptFailed(as('webhooks'), item!.id, {
      status: 500,
      error: 'x',
      retryInSeconds: 1,
    });
    await markDelivered(as('webhooks'), item!.id, 200);
    for (const other of leased) await markDelivered(as('webhooks'), other.id, 200);
  });

  it('shows when an entry was changed behind its back', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 100n);
    for (let i = 0; i < 5; i++) await move(b, x.id, y.id, 1n);
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
    const digest = await booksDigest(db, b.tenant.id);
    expect(await booksDigest(db, b.tenant.id)).toEqual(digest);

    // Somebody with all the rights that there are.
    const tamper = async (sql: string) => {
      await owner.tx(async (tx) => {
        await tx.query('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
        await tx.query(sql, [b.tenant.id]);
        await tx.query('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
      });
      return (await checkInvariants(db, b.tenant.id)).map((v) => v.invariant);
    };
    const note = `note = 'rent' WHERE id = (SELECT min(id) FROM ledger_entries
                    WHERE tenant_id = $1 AND reason = 'transfer')`;
    expect(await tamper(`UPDATE ledger_entries SET ${note}`)).toEqual([
      'every entry is the one that was written',
    ]);
    // And also if every hash after it is computed again: the digest differs.
    const rewrite = `WITH RECURSIVE chain AS (
        SELECT e.id, e.account_id, ledger_entry_hash('\\x', e) AS hash FROM ledger_entries e
         WHERE e.tenant_id = $1
           AND e.id = (SELECT min(id) FROM ledger_entries m WHERE m.account_id = e.account_id)
        UNION ALL
        SELECT n.id, n.account_id, ledger_entry_hash(chain.hash, n)
          FROM chain CROSS JOIN LATERAL (
            SELECT * FROM ledger_entries x
             WHERE x.account_id = chain.account_id AND x.id > chain.id ORDER BY x.id LIMIT 1) n
      )
      UPDATE ledger_entries e SET hash = chain.hash FROM chain WHERE chain.id = e.id`;
    expect(await tamper(rewrite)).toEqual(['the head of an account is its last entry']);
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE ledger_accounts DISABLE TRIGGER USER');
      await tx.query(
        `UPDATE ledger_accounts a SET head = (SELECT hash FROM ledger_entries e
            WHERE e.account_id = a.id ORDER BY id DESC LIMIT 1)
          WHERE tenant_id = $1 AND EXISTS (SELECT 1 FROM ledger_entries e WHERE e.account_id = a.id)`,
        [b.tenant.id],
      );
      await tx.query('ALTER TABLE ledger_accounts ENABLE TRIGGER USER');
    });
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
    expect(await booksDigest(db, b.tenant.id)).not.toEqual(digest);
  });
});

describe('customers', () => {
  /** Customer number and tail of a deposit ID. */
  const parts = (id: bigint) => [id / 1_000_000_000n, id % 1_000_000_000n] as const;

  it('get a number from 1 with a random tail, and the matching W address', async () => {
    const b = await Books.create(db);
    const created = [];
    for (let i = 0; i < 20; i++) created.push(await b.customer());
    expect(created.map((c) => parts(c.muxedId)[0])).toEqual(
      Array.from({ length: 20 }, (_, i) => BigInt(i + 1)),
    );
    expect(new Set(created.map((c) => parts(c.muxedId)[1])).size).toBe(20);
    for (const c of created) {
      expect(c.address).toBe(encodeMuxedContract(b.tenant.account, c.muxedId));
    }
  });

  it('get distinct numbers when created concurrently, with no gaps', async () => {
    const b = await Books.create(db);
    const created = await Promise.all(Array.from({ length: 40 }, () => b.customer()));
    const numbers = created.map((c) => Number(parts(c.muxedId)[0])).sort((x, y) => x - y);
    expect(numbers).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('never get an address that a database has forgotten', async () => {
    // A backup is taken, 200 customers are created, the backup is restored, and 200 others
    // are created.
    const b = await Books.create(db);
    const numbers = async (n: number) => {
      const ids: bigint[] = [];
      for (let i = 0; i < n; i++) ids.push((await b.customer()).muxedId);
      return ids;
    };
    const rollback = new Error('restored');
    const lost: bigint[] = [];
    await db
      .tx(async (tx) => {
        for (let i = 0; i < 200; i++) {
          lost.push((await createCustomer(tx, b.tenant.id, `lost_${i}`)).muxedId);
        }
        throw rollback;
      })
      .catch((e) => expect(e).toBe(rollback));
    const after = await numbers(200);
    expect(after.map((id) => parts(id)[0])).toEqual(lost.map((id) => parts(id)[0]));
    expect(after.filter((id) => lost.includes(id))).toEqual([]);
  });

  it('can be brought back with their address, and get what arrived meanwhile', async () => {
    const b = await Books.create(db);
    const kept = await b.customer('kept');
    // Lost: the database does not know this customer, but their payers know the address.
    const lostId = 7n * 1_000_000_000n + 123_456_789n;
    const address = encodeMuxedContract(b.tenant.account, lostId);
    await b.ingest([b.event({ amount: 30n, toMuxedId: lostId })]);
    await b.ingest([b.event({ amount: 12n, toMuxedId: lostId })]);
    await b.ingest([b.event({ amount: 5n, toMuxedId: lostId + 1n })]);
    expect(await totals(b)).toMatchObject({ suspense: 47n, customers: 0n });

    const restore = (externalRef: string, a = address, id?: string) =>
      db.tx((tx) =>
        restoreCustomer(tx, b.tenant.id, {
          ...{ externalRef, address: a, actor: 'cli:ops', ...(id !== undefined && { id }) },
        }),
      );
    // With the ID that they had, if somebody knows it.
    for (const [id, why] of [
      ['x', 'not the ID of a customer'],
      [kept.id, 'this ID belongs to another customer'],
    ] as const) {
      await expect(restore('user_8841', address, id)).rejects.toThrow(why);
    }
    const id = uuid();
    const { customer, credited } = await restore('user_8841', address, id);
    expect(customer).toMatchObject({ id, externalRef: 'user_8841', address, muxedId: lostId });
    expect(credited.map((d) => d.amount)).toEqual([30n, 12n]);
    expect((await balanceOf(b, customer.id)).balance).toBe(42n);
    expect(await totals(b)).toMatchObject({ suspense: 5n, customers: 42n });
    expect((await b.outbox()).filter((e) => e.type === 'deposit.credited')).toHaveLength(2);

    // Nobody gets a number that has been passed.
    expect(parts((await b.customer()).muxedId)[0]).toBe(8n);

    for (const [ref, a, code] of [
      ['user_8841', encodeMuxedContract(b.tenant.account, lostId + 2n), 'customer_exists'],
      ['somebody', address, 'customer_exists'],
      ['somebody', kept.address, 'customer_exists'],
      ['somebody', encodeMuxedContract(contractId(), lostId + 2n), 'invalid_request'],
      ['somebody', b.tenant.account, 'invalid_request'],
      ['somebody', encodeMuxedContract(b.tenant.account, 0n), 'invalid_request'],
      ['somebody', encodeMuxedContract(b.tenant.account, U64_MAX), 'invalid_request'],
      ['somebody', encodeMuxedContract(b.tenant.account, U64_MAX / 2n), 'invalid_request'],
      ['somebody', 'W123', 'invalid_request'],
    ] as const) {
      await expect(restore(ref, a), `${ref} ${a}`).rejects.toMatchObject({ code });
    }
    expect(parts((await b.customer()).muxedId)[0]).toBe(9n);
  });

  it('cannot get the sequence back', async () => {
    const b = await Books.create(db);
    await b.customer();
    await expect(
      db.query('UPDATE deposit_id_counters SET next = 1 WHERE tenant_id = $1', [b.tenant.id]),
    ).rejects.toThrow('only move forward');
  });

  it('cannot share an external_ref, even when racing', async () => {
    const b = await Books.create(db);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => b.customer('same')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'customer_exists' });
    }
    // Failed attempts did not burn numbers.
    expect(parts((await b.customer()).muxedId)[0]).toBe(2n);
  });

  it('run out of numbers in the end', async () => {
    const b = await Books.create(db);
    await db.query('UPDATE deposit_id_counters SET next = $2 WHERE tenant_id = $1', [
      b.tenant.id,
      (U64_MAX / 1_000_000_000n - 1n).toString(),
    ]);
    const last = await b.customer();
    expect(last.muxedId).toBeLessThanOrEqual(U64_MAX);
    await expect(b.customer()).rejects.toMatchObject({ code: 'muxed_ids_exhausted' });
  });

  it('are credited exactly, up to the largest ID there is', async () => {
    const b = await Books.create(db);
    for (const id of [U64_MAX, U64_MAX - 1n, 2n ** 63n, 2n ** 53n + 1n, 2n ** 53n]) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO customers (id, tenant_id, external_ref, muxed_id, address_w)
         VALUES (gen_random_uuid(), $1, $2, $3, $4) RETURNING id`,
        [b.tenant.id, `u_${id}`, id.toString(), encodeMuxedContract(b.tenant.account, id)],
      );
      await b.ingest([b.event({ amount: id % 1000n, toMuxedId: id })]);
      expect((await balanceOf(b, rows[0]!.id)).balance).toBe(id % 1000n);
    }
  });
});

describe('deposits', () => {
  it('credit the customer and queue a webhook', async () => {
    const b = await Books.create(db);
    const c = await b.customer('user_8841');
    const event = await b.deposit(c, 250_000_000n);
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 250_000_000n, held: 0n });
    expect(await b.outbox()).toEqual([
      {
        type: 'deposit.credited',
        data: {
          customer_id: c.id,
          external_ref: 'user_8841',
          asset: 'USDC',
          asset_contract: b.asset.contract,
          amount: '250000000',
          muxed_id: c.muxedId.toString(),
          from: event.from,
          tx_hash: event.txHash,
          ledger: event.ledger,
          event_id: event.id,
        },
      },
    ]);
    expect(await totals(b)).toMatchObject({ customers: 250_000_000n, world: -250_000_000n });
  });

  it('are credited once, however often they are delivered', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const event = await b.deposit(c, 100n);
    expect(await b.ingest([event, event])).toEqual(['duplicate', 'duplicate']);
    const again = await Promise.all(Array.from({ length: 6 }, () => b.book(event)));
    expect(again.flat()).toEqual(Array(6).fill('duplicate'));
    expect((await balanceOf(b, c.id)).balance).toBe(100n);
    expect(await b.outbox()).toHaveLength(1);
  });

  it('are credited once when racing for the first time', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const event = b.event({ amount: 100n, toMuxedId: c.muxedId });
    const results = await Promise.all(Array.from({ length: 6 }, () => b.book(event)));
    expect(results.flat().filter((r) => r === 'credited')).toHaveLength(1);
    expect((await balanceOf(b, c.id)).balance).toBe(100n);
  });

  it('tell two transfers of one transaction apart', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const first = b.event({ amount: 1n, toMuxedId: c.muxedId });
    await b.ingest([first, another(first)]);
    expect((await balanceOf(b, c.id)).balance).toBe(2n);
  });

  it.each([
    ['no ID', { toMuxedId: null }, 'no_id'],
    ['ID 0', { toMuxedId: 0n }, 'unknown_id'],
    ['an unknown ID', { toMuxedId: 999n }, 'unknown_id'],
    ['an ID just past 2^53', { toMuxedId: 2n ** 53n + 1n }, 'unknown_id'],
    ['a memo-style ID', { toMuxedId: null, hasUnusableMuxedId: true }, 'unusable_id'],
  ])('with %s go to suspense', async (_, overrides, reason) => {
    const b = await Books.create(db);
    await b.customer();
    const event = b.event({ amount: 100n, ...overrides });
    expect(await b.ingest([event])).toEqual(['suspense']);
    expect(await totals(b)).toMatchObject({ customers: 0n, suspense: 100n, world: -100n });
    const [item] = await listSuspense(db, b.tenant.id, { limit: 10, status: 'open' });
    expect(item).toMatchObject({ amount: 100n, reason, txHash: event.txHash });
    expect(await b.outbox()).toMatchObject([
      { type: 'deposit.suspense', data: { suspense_id: item!.id, reason } },
    ]);
  });

  it('for a disabled customer go to suspense', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await db.tx((tx) => setCustomerStatus(tx, b.tenant.id, c.id, 'disabled', 'test'));
    await b.deposit(c, 100n);
    expect((await totals(b)).suspense).toBe(100n);
    const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
    expect(item!.reason).toBe('customer_disabled');
    // Nor can it be assigned to them while they are.
    const assign = () =>
      db.tx((tx) =>
        assignSuspense(tx, b.tenant.id, { id: item!.id, customerId: c.id, actor: 'ops' }),
      );
    await expect(assign()).rejects.toMatchObject({ code: 'customer_disabled' });
  });

  it('of a disabled asset stay in the books, in suspense', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await setAssetEnabled(db, b.tenant.id, b.asset.id, false);
    await b.deposit(c, 100n);
    expect((await totals(b)).suspense).toBe(100n);
  });

  it('of nothing are ignored', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    expect(await b.ingest([b.event({ amount: 0n, toMuxedId: c.muxedId })])).toEqual(['ignored']);
    expect(await b.outbox()).toEqual([]);
  });

  it('issued by the issuer itself arrive as mint', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const event = b.event({ type: 'mint', from: null, amount: 5n, toMuxedId: c.muxedId });
    expect(await b.ingest([event])).toEqual(['credited']);
  });

  it('paid from one tenant pool to another are booked by both', async () => {
    const [a, b] = [await Books.create(db), await Books.create(db)];
    const payer = await a.customer();
    const payee = await b.customer();
    await a.deposit(payer, 100n);
    const w = await a.withdraw(payer, 40n, { destination: payee.address });
    const { nonce } = await a.attempt(w);
    // One on-chain event: same transaction, same index.
    const out = a.payoutEvent(w, nonce);
    b.ledger = out.ledger - 1;
    const incoming = b.event({
      ...out,
      to: b.tenant.account,
      from: a.tenant.account,
      toMuxedId: payee.muxedId,
      token: b.asset.contract,
    });
    expect(await a.ingest([out])).toEqual(['settled']);
    expect(await b.ingest([incoming])).toEqual(['credited']);
    expect((await balanceOf(a, payer.id)).balance).toBe(60n);
    expect((await balanceOf(b, payee.id)).balance).toBe(40n);
  });
});

describe('suspense', () => {
  it('is assigned once, even when racing', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(null, 100n);
    const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
    const assign = (customerId: string) =>
      db.tx((tx) => assignSuspense(tx, b.tenant.id, { id: item!.id, customerId, actor: 'ops' }));
    const results = await Promise.allSettled([assign(x.id), assign(y.id), assign(x.id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'already_assigned' });
    }
    expect(await totals(b)).toMatchObject({ customers: 100n, suspense: 0n });
    expect(await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' })).toEqual([]);
    expect(await listSuspense(db, b.tenant.id, { limit: 1, status: 'assigned' })).toHaveLength(1);
    expect((await b.outbox()).map((e) => e.type)).toEqual(['deposit.suspense', 'deposit.credited']);
  });

  it('cannot be assigned across tenants, or if it is not suspense', async () => {
    const [a, b] = [await Books.create(db), await Books.create(db)];
    const c = await b.customer();
    const mine = await a.customer();
    await a.deposit(null, 100n);
    await a.deposit(mine, 100n);
    const [item] = await listSuspense(db, a.tenant.id, { limit: 1, status: 'open' });
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM chain_events WHERE tenant_id = $1 AND status = 'credited'`,
      [a.tenant.id],
    );
    const assign = (tenantId: string, id: string, customerId: string) =>
      db.tx((tx) => assignSuspense(tx, tenantId, { id, customerId, actor: 'ops' }));
    await expect(assign(b.tenant.id, item!.id, c.id)).rejects.toMatchObject({
      code: 'suspense_not_found',
    });
    await expect(assign(a.tenant.id, item!.id, c.id)).rejects.toMatchObject({
      code: 'customer_not_found',
    });
    for (const id of [rows[0]!.id, '999999999', 'abc', '1; DROP TABLE x', '99999999999999999999']) {
      await expect(assign(a.tenant.id, id, mine.id)).rejects.toMatchObject({
        code: 'suspense_not_found',
      });
    }
  });
});

describe('transfers', () => {
  it('move money without touching the chain', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 100n);
    const t = await move(b, x.id, y.id, 30n);
    expect(t).toMatchObject({ fromCustomerId: x.id, toCustomerId: y.id, amount: 30n });
    expect((await balanceOf(b, x.id)).balance).toBe(70n);
    expect((await balanceOf(b, y.id)).balance).toBe(30n);
    expect((await totals(b)).world).toBe(-100n);
    const [entry] = await customerEntries(db, b.tenant.id, y.id, { limit: 5 });
    expect(entry).toMatchObject({
      amount: 30n,
      balanceAfter: 30n,
      reason: 'transfer',
      refId: t.id,
    });
  });

  it('never overdraw under concurrency', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 500n);
    const results = await Promise.allSettled(
      Array.from({ length: 80 }, () => move(b, x.id, y.id, 10n)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(50);
    expect((await balanceOf(b, x.id)).balance).toBe(0n);
    expect((await balanceOf(b, y.id)).balance).toBe(500n);
  });

  it('in opposite directions do not deadlock', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 1_000n);
    await b.deposit(y, 1_000n);
    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        i % 2 ? move(b, x.id, y.id, 1n) : move(b, y.id, x.id, 1n),
      ),
    );
    expect((await balanceOf(b, x.id)).balance).toBe(1_000n);
  });

  it('are refused without funds, to oneself, across tenants and for disabled customers', async () => {
    const [b, other] = [await Books.create(db), await Books.create(db)];
    const [x, y] = [await b.customer(), await b.customer()];
    const foreign = await other.customer();
    await b.deposit(x, 10n);
    await expect(move(b, x.id, y.id, 11n)).rejects.toMatchObject({
      code: 'insufficient_funds',
      details: { available: '10' },
    });
    await expect(move(b, x.id, x.id, 1n)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(move(b, x.id, foreign.id, 1n)).rejects.toMatchObject({
      code: 'customer_not_found',
    });
    await db.tx((tx) => setCustomerStatus(tx, b.tenant.id, y.id, 'disabled', 'test'));
    await expect(move(b, x.id, y.id, 1n)).rejects.toMatchObject({ code: 'customer_disabled' });
  });

  it('cannot spend money that is on hold', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 100n);
    await b.withdraw(x, 80n);
    await expect(move(b, x.id, y.id, 21n)).rejects.toMatchObject({ code: 'insufficient_funds' });
    await move(b, x.id, y.id, 20n);
  });
});

describe('withdrawals', () => {
  it('hold, then settle when the outflow is seen on-chain', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n, { fee: 2n });
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 100n, held: 42n, available: 58n });

    const { nonce } = await b.attempt(w);
    expect((await b.reload(w)).status).toBe('submitted');
    const event = b.payoutEvent(w, nonce);
    expect(await b.ingest([event])).toEqual(['settled']);

    expect(await b.reload(w)).toMatchObject({
      status: 'confirmed',
      txHash: event.txHash,
      settledLedger: event.ledger,
    });
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 58n, held: 0n });
    expect(await totals(b)).toMatchObject({ customers: 58n, fees: 2n, world: -60n, held: 0n });
    expect((await b.outbox()).at(-1)).toMatchObject({
      type: 'withdrawal.confirmed',
      data: { withdrawal_id: w.id, amount: '40', fee: '2', tx_hash: event.txHash },
    });
    // Delivered again: nothing happens.
    expect(await b.ingest([event])).toEqual(['duplicate']);
  });

  it('are matched by nonce, whatever transaction landed them', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const { nonce } = await b.attempt(w);
    await db.query('UPDATE withdrawal_attempts SET tx_hash = $2 WHERE withdrawal_id = $1', [
      w.id,
      'aa'.repeat(32),
    ]);
    // The customer replayed our signed entry from their own account.
    const event = b.payoutEvent(w, nonce, { txHash: 'bb'.repeat(32) });
    expect(await b.ingest([event])).toEqual(['settled']);
    expect((await b.reload(w)).txHash).toBe('bb'.repeat(32));
    expect((await b.tenantNow()).withdrawalsPausedAt).toBeNull();
  });

  it('of equal amount to one destination settle one by one', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const destination = accountAddress();
    const ws = [
      await b.withdraw(c, 10n, { destination }),
      await b.withdraw(c, 10n, { destination }),
    ];
    const nonces = [(await b.attempt(ws[0]!)).nonce, (await b.attempt(ws[1]!)).nonce];
    // Someone batched both entries into one transaction.
    const first = b.payoutEvent(ws[0]!, 0n, { spentNonces: nonces });
    expect(await b.ingest([first, another(first)])).toEqual(['settled', 'settled']);
    for (const w of ws) expect((await b.reload(w)).status).toBe('confirmed');
  });

  it('to one account under two IDs are told apart', async () => {
    const b = await Books.create(db);
    const [c, d] = [await b.customer(), await b.customer()];
    await b.deposit(c, 100n);
    await b.deposit(d, 100n);
    const exchange = contractId();
    const pay = (who: typeof c, id: bigint) =>
      b.withdraw(who, 10n, { destination: encodeMuxedContract(exchange, id) });
    const [first, second] = [await pay(c, 1n), await pay(d, 2n)];
    const nonces = [(await b.attempt(first)).nonce, (await b.attempt(second)).nonce];
    // Even if both were spent in one transaction, only what was paid is settled.
    const event = b.payoutEvent(second, 0n, { spentNonces: nonces });
    expect(event.toMuxedId).toBe(2n);
    expect(await b.ingest([event])).toEqual(['settled']);
    expect((await b.reload(first)).status).toBe('submitted');
    expect((await b.reload(second)).status).toBe('confirmed');
  });

  it('paid to the issuer settle on the burn event', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n, { destination: b.asset.issuer! });
    const { nonce } = await b.attempt(w);
    const event = b.payoutEvent(w, nonce, { type: 'burn', to: null });
    expect(await b.ingest([event])).toEqual(['settled']);
  });

  it.each([
    ['another amount', { amount: 41n }],
    ['another destination', { to: accountAddress() }],
    ['another ID', { toMuxedId: 5n }],
    ['an ID that is not a number', { hasUnusableMuxedId: true }],
    ['another nonce', { spentNonces: [12345n] }],
    ['no authorization by the pool', { spentNonces: [] }],
    ['the type of a clawback', { type: 'clawback' as const }],
  ])('are not settled by an outflow with %s', async (_, overrides) => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const { nonce } = await b.attempt(w);
    expect(await b.ingest([b.payoutEvent(w, nonce, overrides)])).toEqual(['unexpected']);
    expect((await b.reload(w)).status).toBe('submitted');
    expect((await balanceOf(b, c.id)).held).toBe(40n);
  });

  it('are not settled by an outflow of another asset', async () => {
    const b = await Books.create(db);
    const other = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 100n,
        openingLedger: b.ledger,
      }),
    );
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const { nonce } = await b.attempt(w);
    const event = b.payoutEvent(w, nonce, { token: other.contract });
    const asset = await resolveAsset(db, b.tenant.id, other.id);
    expect(await db.tx((tx) => bookEvent(tx, b.tenant, asset, event))).toEqual(['unexpected']);
    expect((await b.reload(w)).status).toBe('submitted');
    expect((await balanceOf(b, c.id)).held).toBe(40n);
  });

  it('are refused without funds, to the pool, to the token, and to nonsense', async () => {
    const b = await Books.create(db);
    const [c, other] = [await b.customer(), await b.customer()];
    await b.deposit(c, 100n);
    await expect(b.withdraw(c, 100n, { fee: 1n })).rejects.toMatchObject({
      code: 'insufficient_funds',
    });
    for (const destination of [b.tenant.account, other.address]) {
      await expect(b.withdraw(c, 1n, { destination })).rejects.toMatchObject({
        code: 'use_internal_transfer',
      });
    }
    for (const destination of [b.asset.contract, 'nonsense', '']) {
      await expect(b.withdraw(c, 1n, { destination })).rejects.toMatchObject({
        code: 'invalid_destination',
      });
    }
    expect((await balanceOf(b, c.id)).held).toBe(0n);
  });

  it('never overdraw under concurrency', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, () => b.withdraw(c, 10n, { fee: 1n })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(9);
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 100n, held: 99n, available: 1n });
  });

  it('are not signed before the money was shown to exist', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    expect((await b.reconcile()).status).toBe('ok');
    // An RPC that lies: the books have this deposit, the chain does not.
    await b.deposit(c, 500n);
    const w = await b.withdraw(c, 550n);
    expect(w.requestedLedger).toBe(b.ledger);
    const sign = () =>
      db.tx((tx) =>
        beginAttempt(tx, {
          withdrawal: w,
          tip: b.ledger,
          signedLedger: b.ledger,
          expirationLedger: b.ledger + 60,
          func: 'f',
          auth: 'a',
        }),
      );

    // Proof from before the request says nothing about what came after.
    expect(await b.backed(w)).toBe(false);
    expect(await sign()).toBeNull();
    // Nor does a look that finds the hole.
    expect((await b.reconcile(-500n)).status).toBe('mismatch');
    expect(await sign()).toBeNull();
    expect((await b.tenantNow()).withdrawalsPausedAt).not.toBeNull();

    // The database does not take the application's word for it.
    const forge = (sql: string, values: unknown[]) =>
      expect(db.query(sql, values)).rejects.toThrow();
    await forge('UPDATE withdrawals SET requested_ledger = 1 WHERE id = $1', [w.id]);
    await db.query('UPDATE withdrawals SET requested_ledger = 0 WHERE id = $1', [w.id]);
    expect((await b.reload(w)).requestedLedger).toBe(w.requestedLedger);
    await forge(
      `INSERT INTO reconciliations (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status)
       VALUES ($1, $2, $3, 100, 600, 'ok')`,
      [b.tenant.id, b.asset.id, b.ledger],
    );
    await forge(`UPDATE reconciliations SET status = 'ok' WHERE tenant_id = $1`, [b.tenant.id]);
    await forge('UPDATE books_proofs SET ledger_seq = 1 WHERE tenant_id = $1', [b.tenant.id]);
  });

  it('wait for whatever moved last, also if it is ahead of where ingestion is', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const paid = await b.withdraw(c, 5n);
    const requested = async () => (await b.withdraw(c, 1n)).requestedLedger;
    // In the middle of a ledger, the cursor is at the end of the one before.
    const events: PoolEvent[] = [
      b.event({ amount: 1n, toMuxedId: c.muxedId }),
      b.event({ amount: 1n }),
      b.payoutEvent(paid, paid.nonce),
      b.event({ from: b.tenant.account, to: accountAddress(), amount: 1n, spentNonces: [] }),
    ];
    for (const event of events) {
      await b.book(event);
      await b.resume({ despiteShortfall: true });
      expect(await requested()).toBe(event.ledger);
    }
    // What moves nothing, and other assets, do not count.
    await b.book(b.event({ amount: 0n }));
    expect(await requested()).toBe(events.at(-1)!.ledger);
    b.ledger += 5;
    await b.ingest([], b.ledger);
    expect(await requested()).toBe(b.ledger);
  });

  it('wait for a proof that does not depend on the number of customers', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    await b.reconcile();
    const rows = async () =>
      (await db.query('SELECT 1 FROM reconciliations WHERE tenant_id = $1', [b.tenant.id]))
        .rowCount;
    expect(await rows()).toBe(1);

    // Good news moves the proof and leaves no row; the latest result says so.
    await b.deposit(c, 50n);
    const w = await b.withdraw(c, 150n);
    expect(await b.backed(w)).toBe(false);
    const quick = (onChain: bigint) =>
      recordReconciliation(db, b.asset, { ledgerSeq: b.ledger, onChain }, { forTheRecord: false });
    expect(await quick(150n)).toMatchObject({ status: 'ok', ledgerSeq: b.ledger, onChain: 150n });
    // That the total is right is not enough.
    expect(await b.backed(w)).toBe(false);
    await b.compared();
    expect(await b.backed(w)).toBe(true);
    expect(await rows()).toBe(1);
    expect((await latestReconciliations(db, b.tenant.id))[0]).toMatchObject({
      status: 'ok',
      ledgerSeq: b.ledger,
      onChain: 150n,
      ledgerTotal: 150n,
      difference: 0n,
    });

    // Bad news is recorded and raised, however it was found.
    await b.deposit(c, 1n);
    expect(await quick(150n)).toMatchObject({ status: 'mismatch', difference: -1n });
    expect(await rows()).toBe(2);
    expect((await latestReconciliations(db, b.tenant.id))[0]).toMatchObject({ status: 'mismatch' });
    expect((await b.outbox()).at(-1)).toMatchObject({ type: 'reconciliation.mismatch' });
    // And so is its end.
    expect(await quick(151n)).toMatchObject({ status: 'ok' });
    expect(await rows()).toBe(3);
  });

  it.each(['asset', 'customer', 'tenant'] as const)(
    'are not signed or sent while their %s is stopped',
    async (what) => {
      const b = await Books.create(db);
      const c = await b.customer();
      await b.deposit(c, 100n);
      const queued = await b.withdraw(c, 10n);
      const signed = await b.withdraw(c, 10n);
      await b.attempt(signed);
      const stop = () =>
        db.tx(async (tx) => {
          if (what === 'asset') return setAssetEnabled(tx, b.tenant.id, b.asset.id, false);
          if (what === 'tenant') return pauseWithdrawals(tx, b.tenant.id, 'test', 'test');
          return setCustomerStatus(tx, b.tenant.id, c.id, 'disabled', 'test');
        });
      await stop();
      await expect(b.attempt(queued)).rejects.toThrow('attempt refused');
      for (const w of [queued, signed]) {
        expect(await sendingStopped(db, w.id)).toMatch(/disabled|paused/);
      }
      // What is signed already has to be followed, whatever happens.
      const due = await leaseWithdrawals(db, { limit: 100, leaseSeconds: 60 });
      const mine = due.filter((w) => w.tenantId === b.tenant.id).map((w) => w.id);
      expect(mine).toEqual([signed.id]);
      const event = b.payoutEvent(signed, signed.nonce);
      expect(await b.ingest([event])).toEqual(['settled']);

      await db.tx(async (tx) => {
        await setAssetEnabled(tx, b.tenant.id, b.asset.id, true);
        const { withdrawalsPausedAt: seen } = await b.tenantNow();
        await resumeWithdrawals(tx, b.tenant.id, 'test', seen!);
        await setCustomerStatus(tx, b.tenant.id, c.id, 'active', 'test');
      });
      expect(await sendingStopped(db, queued.id)).toBeNull();
      await b.attempt(queued);
    },
  );

  it('cannot slip past somebody who stops them at the same time', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 10n);
    await b.reconcile();
    const params = {
      withdrawal: w,
      tip: b.ledger,
      signedLedger: b.ledger,
      expirationLedger: b.ledger + 60,
      func: 'func',
      auth: 'auth',
    };
    // The pause is not committed yet when the signature is about to be recorded.
    let begun: Promise<unknown> = Promise.resolve();
    await db.tx(async (tx) => {
      await pauseWithdrawals(tx, b.tenant.id, 'test', 'test');
      begun = db.tx((other) => beginAttempt(other, params));
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(await begun).toBeNull();
  });

  it('of a disabled asset are refused, and so are transfers', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 100n);
    await setAssetEnabled(db, b.tenant.id, b.asset.id, false);
    await expect(b.withdraw(x, 10n)).rejects.toMatchObject({ code: 'asset_disabled' });
    await expect(move(b, x.id, y.id, 1n)).rejects.toMatchObject({ code: 'asset_disabled' });
  });

  it('have one nonce, which depends on nothing a database could forget', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n, { key: 'order-1' });
    const { rows } = await db.query<{ nonce_key: Buffer }>(
      'SELECT nonce_key FROM tenants WHERE id = $1',
      [b.tenant.id],
    );
    expect(rows[0]!.nonce_key).toHaveLength(32);
    expect(w.nonce).toBe(payoutNonce(rows[0]!.nonce_key, b.tenant.account, 'order-1'));
    const other = await b.withdraw(c, 40n, { key: 'order-2' });
    expect(other.nonce).not.toBe(w.nonce);

    // Every attempt is made with it.
    const first = await b.attempt(w, 5);
    expect(first.nonce).toBe(w.nonce);
    b.ledger = first.expirationLedger;
    await b.ingest([], b.ledger);
    await b.reconcile();
    expect(await db.tx((tx) => closeDeadAttempt(tx, w, first, { ledger: b.ledger }))).toBe(true);
    expect((await b.attempt(w)).nonce).toBe(w.nonce);

    // No code can change that.
    await expect(
      db.query('UPDATE withdrawals SET nonce = nonce + 1 WHERE id = $1', [w.id]),
    ).rejects.toThrow('terms cannot change');
    await expect(
      db.query(
        `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, expiration_ledger,
                                          func_xdr, auth_xdr, state)
         SELECT gen_random_uuid(), tenant_id, id, nonce + 1, 1, '', '', 'live'
           FROM withdrawals WHERE id = $1`,
        [other.id],
      ),
    ).rejects.toThrow('violates foreign key');
  });

  it('that were made are settled, even if this database never signed them', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    // What a backup looks like: the payout is pending, and was made since.
    const w = await b.withdraw(c, 40n, { fee: 2n });
    const event = b.payoutEvent(w, w.nonce);
    expect(await b.ingest([event])).toEqual(['settled']);
    expect(await b.reload(w)).toMatchObject({ status: 'confirmed', txHash: event.txHash });
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 58n, held: 0n });
    expect((await b.tenantNow()).withdrawalsPausedAt).toBeNull();
    expect((await b.reconcile()).status).toBe('ok');
  });

  it('can be declared unpaid by a human, but not against the evidence', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const declare = async () =>
      db.tx(async (tx) =>
        declareUnpaid(tx, await b.reload(w), { actor: 'cli:ops', reason: 'INC-9' }),
      );
    expect(await declare()).toBe('no_attempt');
    const attempt = await b.attempt(w, 10);
    expect(await declare()).toBe('open');
    b.ledger = attempt.expirationLedger;
    await b.ingest([], b.ledger);
    expect(await declare()).toBe('unproven');
    await b.reconcile();
    expect(await declare()).toBe('done');
    expect((await b.reload(w)).status).toBe('pending');
    const { rows } = await db.query(
      `SELECT actor, detail ->> 'reason' AS reason FROM audit_log
        WHERE tenant_id = $1 AND action = 'withdrawal.declared_unpaid' AND target = $2`,
      [b.tenant.id, w.id],
    );
    expect(rows).toEqual([{ actor: 'cli:ops', reason: 'INC-9' }]);
  });

  it('that fit an unexplained outflow are not given up on', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 200n);
    const w = await b.withdraw(c, 40n);
    const attempt = await b.attempt(w, 10);
    expect(await fittingOutflow(db, w, attempt)).toBeNull();
    // The same terms, but the nonce of somebody else. Or that is what the RPC says.
    const event = b.payoutEvent(w, 12345n);
    await b.ingest([event]);
    expect(await fittingOutflow(db, w, attempt)).toBe(event.id);
    b.ledger = attempt.expirationLedger;
    await b.ingest([], b.ledger);
    await b.reconcile();
    // Not even with the chain's word that the nonce was not spent.
    const close = () => db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }));
    expect(await close()).toBe(false);

    const declare = (despite?: string[]) =>
      db.tx((tx) =>
        declareUnpaid(tx, w, { actor: 'cli:ops', reason: 'sure', ...(despite && { despite }) }),
      );
    expect(await declare()).toEqual({ fits: event.id });
    expect(await declare(['another'])).toEqual({ fits: event.id });
    expect(await declare([event.id])).toBe('done');
    expect((await b.reload(w)).status).toBe('pending');
  });

  it.each([
    ['another amount', { amount: 41n }],
    ['another place', { to: accountAddress() }],
    ['nobody: it was clawed back', { type: 'clawback', to: null, spentNonces: [] }],
  ] as const)('are not held up by an outflow to %s', async (_, what) => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 200n);
    b.ledger += 10;
    await b.ingest([], b.ledger);
    const w = await b.withdraw(c, 40n);
    const attempt = await b.attempt(w, 10);
    await b.ingest([b.payoutEvent(w, 12345n, what as Partial<PoolEvent>)]);
    expect(await fittingOutflow(db, w, attempt)).toBeNull();
    b.ledger = attempt.expirationLedger;
    await b.ingest([], b.ledger);
    await b.reconcile();
    const close = db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }));
    expect(await close).toBe(true);
  });

  it('are not held up by an outflow from before there was a signature', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 200n);
    const w = await b.withdraw(c, 40n);
    await b.ingest([b.payoutEvent(w, 12345n)]);
    b.ledger += 10;
    await b.ingest([], b.ledger);
    await b.resume({ despiteShortfall: true });
    const attempt = await b.attempt(w, 10);
    expect(await fittingOutflow(db, w, attempt)).toBeNull();
    b.ledger = attempt.expirationLedger;
    await b.ingest([], b.ledger);
    await b.reconcile();
    const close = db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }));
    expect(await close).toBe(true);
  });

  it('are not requested again if the chain has seen them already', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const destination = accountAddress();
    const order = { key: 'order-1', destination };
    const w = await b.withdraw(c, 40n, order);

    // After a restore: the payout was made, but the database has never heard of it.
    const restored = await Books.create(db);
    const customer = await restored.customer();
    await restored.deposit(customer, 100n);
    const { rows } = await db.query<{ nonce_key: Buffer }>(
      'SELECT nonce_key FROM tenants WHERE id = $1',
      [restored.tenant.id],
    );
    const nonce = payoutNonce(rows[0]!.nonce_key, restored.tenant.account, 'order-1');
    expect(nonce).not.toBe(w.nonce); // another account
    const event = restored.event({
      from: restored.tenant.account,
      to: destination,
      amount: 40n,
      spentNonces: [nonce],
    });
    expect(await restored.ingest([event])).toEqual(['unexpected']);
    // Whoever asks hears that first, whatever else there is to say.
    const asked = { code: 'already_paid' };
    expect((await restored.tenantNow()).withdrawalsPausedAt).not.toBeNull();
    await expect(restored.withdraw(customer, 40n, order)).rejects.toMatchObject(asked);
    await restored.resume({ despiteShortfall: true });
    await expect(restored.withdraw(customer, 1_000n, order)).rejects.toMatchObject(asked);
    const status = (to: 'active' | 'disabled') =>
      db.tx((tx) => setCustomerStatus(tx, restored.tenant.id, customer.id, to, 'cli:ops'));
    await status('disabled');
    await expect(restored.withdraw(customer, 40n, order)).rejects.toMatchObject(asked);
    await status('active');

    // With the same terms or with others: this key has paid.
    for (const amount of [40n, 41n]) {
      await expect(restored.withdraw(customer, amount, order)).rejects.toMatchObject({
        code: 'already_paid',
        details: { tx_hash: event.txHash, ledger: event.ledger, event_id: event.id },
      });
    }
    expect(await balanceOf(restored, customer.id)).toMatchObject({ balance: 100n, held: 0n });
    await restored.withdraw(customer, 41n, { key: 'order-2' });
  });

  it('are known by the event that they were, if one transaction has made several', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 1_000n);
    const other = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 500n,
        openingLedger: b.ledger,
      }),
    );
    const g = accountAddress();
    const [one, two] = [1n, 2n].map((id) =>
      new MuxedAccount(new Account(g, '0'), id.toString()).accountId(),
    ) as [string, string];
    const asked: { key: string; amount: bigint; destination: string; asset: string }[] = [
      { key: 'a', amount: 70n, destination: g, asset: 'USDC' },
      { key: 'b', amount: 100n, destination: accountAddress(), asset: 'USDC' },
      { key: 'c', amount: 70n, destination: accountAddress(), asset: 'USDC' },
      { key: 'd', amount: 70n, destination: g, asset: 'EURC' },
      { key: 'e', amount: 70n, destination: one, asset: 'USDC' },
      { key: 'f', amount: 70n, destination: two, asset: 'USDC' },
      { key: 'g', amount: 100n, destination: g, asset: 'USDC' },
    ];
    const nonces = await Promise.all(
      asked.map(async ({ key }) => {
        const { rows } = await db.query<{ n: string }>('SELECT free_nonce($1, $2) AS n', [
          b.tenant.id,
          key,
        ]);
        return BigInt(rows[0]!.n);
      }),
    );
    const first = b.event({ amount: 1n, from: b.tenant.account, spentNonces: nonces });
    const made: PoolEvent[] = [];
    for (const [i, { amount, destination, asset }] of asked.entries()) {
      const { base, muxedId } = parseAddress(destination);
      const token = asset === 'USDC' ? b.asset.contract : other.contract;
      made.push({
        ...first,
        ...{ amount, token, to: base, toMuxedId: muxedId, eventIndex: i },
        id: formatEventId({ ...parseEventId(first.id), event: i }),
      });
    }
    await db.tx(async (tx) => {
      for (const event of made) {
        const asset = event.token === other.contract ? other : b.asset;
        expect(await bookEvent(tx, b.tenant, asset, event)).toEqual(['unexpected']);
      }
    });
    const named: unknown[] = [];
    for (const { key, ...terms } of asked) {
      for (const asset of [terms.asset, terms.asset === 'USDC' ? b.asset.id : other.contract]) {
        const refused = db.tx((tx) =>
          requestWithdrawal(tx, b.tenant.id, {
            ...{ ...terms, asset, customerId: c.id, idempotencyKey: key },
          }),
        );
        named.push(
          await refused.catch((e: { details: { event_id: string } }) => e.details.event_id),
        );
      }
    }
    expect(named).toEqual(made.flatMap((e) => [e.id, e.id]));
  });

  it('are not signed once their nonce has been spent on other terms', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const event = b.payoutEvent(w, w.nonce, { amount: 39n });
    expect(await b.ingest([event])).toEqual(['unexpected']);
    const outbox = await b.outbox();
    expect(outbox.at(-1)).toMatchObject({
      type: 'outflow.unexpected',
      data: { withdrawal_id: w.id, event_id: event.id },
    });
    await b.resume({ despiteShortfall: true });
    await expect(b.attempt(w)).rejects.toThrow('attempt refused');
  });

  it('cannot be given up without evidence, whatever the code does', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const attempt = await b.attempt(w, 10);
    const close = (set: string) =>
      db.query(`UPDATE withdrawal_attempts SET state = 'dead' ${set} WHERE id = $1`, [attempt.id]);
    const unspent = `, unspent_ledger = ${attempt.expirationLedger}`;
    // Not before it has expired, as far as anybody has read, and the books were right.
    await expect(close(unspent)).rejects.toThrow('can still land');
    b.ledger = attempt.expirationLedger - 1;
    await b.ingest([]);
    await b.reconcile();
    await expect(close(unspent)).rejects.toThrow('can still land');
    b.ledger = attempt.expirationLedger;
    await b.ingest([]);
    await expect(close(unspent)).rejects.toThrow('can still land');
    await b.reconcile();
    // Nor without the chain's word, or somebody's.
    await expect(close('')).rejects.toThrow('dead_means_unspent');
    await expect(close(`, unspent_ledger = ${attempt.expirationLedger - 1}`)).rejects.toThrow(
      'dead_means_unspent',
    );
    await close(unspent);
    await db.query(`UPDATE withdrawals SET status = 'pending' WHERE id = $1`, [w.id]);
  });

  it('settle when they land at the moment they are signed', async () => {
    // After a restore the worker may sign a payout while its outflow is being read.
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    await b.reconcile();
    const event = b.payoutEvent(w, w.nonce);
    let settled: Promise<unknown> = Promise.resolve();
    await db.tx(async (tx) => {
      await beginAttempt(tx, {
        withdrawal: w,
        tip: b.ledger,
        signedLedger: b.ledger,
        expirationLedger: b.ledger + 60,
        func: 'func',
        auth: 'auth',
      });
      settled = b.ingest([event]);
      await new Promise((r) => setTimeout(r, 200)); // it waits for the row
    });
    expect(await settled).toEqual(['settled']);
    const { rows } = await db.query(
      'SELECT state FROM withdrawal_attempts WHERE withdrawal_id = $1',
      [w.id],
    );
    expect(rows).toEqual([{ state: 'landed' }]);
    expect(await checkInvariants(db, b.tenant.id)).toEqual([]);
  });

  it('have at most one live authorization', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => b.attempt(w)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('cannot fail while a signature is out: the hold would free money that can still leave', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    await b.attempt(w);
    expect(await b.fail(w)).toBe('not_pending');
    expect((await b.reload(w)).status).toBe('submitted');
    // Nor unless the books were found to match the chain not long before it was asked.
    const queued = await b.withdraw(c, 1n);
    const ask = (unspentAt: number) =>
      db.tx((tx) =>
        failWithdrawal(
          tx,
          queued.id,
          { code: 'x', message: 'x' },
          {
            unspentAt,
            signatureLedgers: 0,
          },
        ),
      );
    expect(await ask(b.ledger + PROVEN_WITHIN + 1)).toBe('unproven');
    expect((await b.reload(queued)).status).toBe('pending');
    expect(await ask(b.ledger + PROVEN_WITHIN)).toBe('failed');
    expect(await balanceOf(b, c.id)).toMatchObject({ held: 40n, available: 60n });
  });

  it('can be retried or failed only once no event can have been missed', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const attempt = await b.attempt(w, 10);
    const close = () => db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }));
    const fate = () => attemptFate(db, w, attempt);

    // Proof from before it expired says nothing about what happened after.
    b.ledger = attempt.expirationLedger - 1;
    await b.ingest([], b.ledger);
    expect((await b.reconcile()).status).toBe('ok');

    // The chain is past it, but ingestion is not: an event may be waiting.
    b.ledger = attempt.expirationLedger + 5;
    expect(await fate()).toBe('open');
    expect(await close()).toBe(false);

    // Everything is ingested, but the RPC may have left something out.
    await b.ingest([], b.ledger);
    expect(await fate()).toBe('unproven');
    expect(await close()).toBe(false);
    expect((await b.reconcile(-40n)).status).toBe('mismatch');
    expect(await fate()).toBe('unproven');
    expect(await close()).toBe(false);

    // A match at the same ledger does not settle it. One at a later ledger does.
    expect((await b.reconcile()).status).toBe('ok');
    expect(await fate()).toBe('unproven');
    b.ledger += 1;
    await b.ingest([], b.ledger);
    expect((await b.reconcile()).status).toBe('ok');
    expect(await fate()).toBe('dead');
    expect(await close()).toBe(true);
    expect(await close()).toBe(false);
    expect((await b.reload(w)).status).toBe('pending');
    expect(await liveAttempt(db, w.id)).toBeNull();
    expect((await balanceOf(b, c.id)).held).toBe(40n);

    // Now it may fail for good, and the hold is released.
    await b.fail(w, 'expired', 'never landed');
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 100n, held: 0n });
    expect((await b.outbox()).at(-1)).toMatchObject({
      type: 'withdrawal.failed',
      data: { withdrawal_id: w.id, error: { code: 'expired' } },
    });
  });

  it('do not use up an attempt that no submitter ever took', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const expire = async (attempt: Awaited<ReturnType<Books['attempt']>>) => {
      b.ledger = attempt.expirationLedger;
      await b.ingest([], b.ledger);
      await b.reconcile();
      expect(await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }))).toBe(
        true,
      );
    };
    const unavailable = await b.attempt(w, 5);
    for (let i = 0; i < 3; i++) {
      await recordOutcome(db, unavailable.id, { outcome: 'unavailable', error: 'busy' });
    }
    await expire(unavailable);
    expect(await countAttempts(db, w.id)).toBe(0);

    const taken = await b.attempt(w, 5);
    await recordOutcome(db, taken.id, { outcome: 'unknown' });
    await recordOutcome(db, taken.id, { outcome: 'unavailable' });
    await expire(taken);
    expect(await countAttempts(db, w.id)).toBe(1);

    // Its process died before recording anything: it may have been sent.
    await expire(await b.attempt(w, 5));
    expect(await countAttempts(db, w.id)).toBe(2);
  });

  it('that landed in the very last valid ledger are not mistaken for expired', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const attempt = await b.attempt(w, 10);
    const event = b.payoutEvent(w, attempt.nonce, { ledger: attempt.expirationLedger });
    await b.ingest([event], attempt.expirationLedger);
    await b.reconcile();
    expect(await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }))).toBe(false);
    expect((await b.reload(w)).status).toBe('confirmed');
  });

  it('whose event was missed are booked when ingestion is rewound', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const funding = await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    const attempt = await b.attempt(w, 10);
    const event = b.payoutEvent(w, attempt.nonce);
    b.ledger = attempt.expirationLedger + 1;
    await b.ingest([], b.ledger);
    await b.reconcile(-40n);
    expect(await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }))).toBe(false);

    const rewind = (ledger: number) => db.tx((tx) => rewindCursor(tx, b.tenant.id, ledger));
    expect(await rewind(b.ledger + 1)).toBe(false);
    expect(await rewind(1_000)).toBe(true);
    expect(await attemptFate(db, w, attempt)).toBe('open');
    expect(await b.ingest([funding, event], b.ledger)).toEqual(['duplicate', 'settled']);
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 60n, held: 0n });
    expect((await b.reconcile()).status).toBe('ok');
  });

  it('are leased to one worker at a time and re-leased after a crash', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const created = await Promise.all(Array.from({ length: 6 }, () => b.withdraw(c, 1n)));
    const mine = new Set(created.map((w) => w.id));
    const lease = async (leaseSeconds = 60) =>
      (await leaseWithdrawals(db, { limit: 100, leaseSeconds })).filter((w) => mine.has(w.id));

    const batches = await Promise.all([lease(), lease(), lease()]);
    const ids = batches.flat().map((w) => w.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(await lease()).toEqual([]);

    // A worker that is still at it keeps its lease; one that gave it back cannot.
    await extendLease(db, ids[1]!, 60);
    expect(await lease()).toEqual([]);
    await releaseWithdrawal(db, ids[0]!, 0);
    await extendLease(db, ids[0]!, 60);
    expect((await lease(0)).map((w) => w.id)).toEqual([ids[0]]);
    // That lease has already run out, as if its worker had died.
    expect((await lease()).map((w) => w.id)).toEqual([ids[0]]);
  });

  it('stop when paused, except those already signed', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const signed = await b.withdraw(c, 1n);
    await b.attempt(signed);
    const queued = await b.withdraw(c, 1n);
    await db.tx((tx) => pauseWithdrawals(tx, b.tenant.id, 'drill', 'ops'));

    await expect(b.withdraw(c, 1n)).rejects.toMatchObject({ code: 'withdrawals_paused' });
    await expect(b.attempt(queued)).rejects.toThrow('attempt refused');
    const leased = (await leaseWithdrawals(db, { limit: 100, leaseSeconds: 1 })).map((w) => w.id);
    expect(leased).toContain(signed.id);
    expect(leased).not.toContain(queued.id);

    expect(await b.resume()).toBe(true);
    await b.attempt(queued);
  });

  it('are not started again over an alert that nobody has seen', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const theft = () =>
      b.event({ from: b.tenant.account, to: accountAddress(), amount: 5n, spentNonces: [] });
    await b.ingest([theft()]);
    // What is covered, so that only the alerts are in the way.
    await b.deposit(null, 100n);
    const shown = (await b.tenantNow()).withdrawalsPausedAt!;
    const resume = (seen: Date) =>
      db.tx((tx) => resumeWithdrawals(tx, b.tenant.id, 'ops', seen, { despiteShortfall: true }));
    await b.ingest([theft()]);
    const paused = await b.tenantNow();
    await expect(resume(shown)).rejects.toMatchObject({
      code: 'withdrawals_paused',
      message: 'payouts were stopped again meanwhile',
      details: {
        reason: paused.withdrawalsPausedReason,
        since: paused.withdrawalsPausedAt!.toISOString(),
      },
    });
    expect(paused.withdrawalsPausedReason!.match(/unexpected transfer/g)).toHaveLength(2);
    const pause = (reason: string, actor: string) =>
      db.tx((tx) => pauseWithdrawals(tx, b.tenant.id, reason, actor));
    // The same alert again says nothing new.
    expect(await pause(paused.withdrawalsPausedReason!.split('; ')[0]!, 'system')).toBe(false);
    expect(await b.tenantNow()).toEqual(paused);
    // A human who stops what is stopped has a reason of their own.
    expect(await pause('drill', 'ops')).toBe(true);
    await expect(resume(paused.withdrawalsPausedAt!)).rejects.toThrow('stopped again meanwhile');
    const once = await b.tenantNow();
    // Also if it is the same one.
    expect(await pause('drill', 'ops')).toBe(true);
    await expect(resume(once.withdrawalsPausedAt!)).rejects.toThrow('stopped again meanwhile');
    const drill = await b.tenantNow();
    expect(drill.withdrawalsPausedReason).toBe(`${paused.withdrawalsPausedReason}; drill`);
    expect(await resume(drill.withdrawalsPausedAt!)).toBe(true);
    expect((await b.tenantNow()).withdrawalsPausedAt).toBeNull();
    expect(await resume(drill.withdrawalsPausedAt!)).toBe(false);
  });
});

describe('unexpected outflows', () => {
  it.each(['clawback', 'burn', 'transfer'] as const)(
    'by %s debit suspense, alert and trip the breaker',
    async (type) => {
      const b = await Books.create(db);
      const c = await b.customer();
      await b.deposit(c, 100n);
      const event = b.event({
        type,
        from: b.tenant.account,
        to: type === 'transfer' ? accountAddress() : null,
        amount: 30n,
        spentNonces: [],
      });
      expect(await b.ingest([event])).toEqual(['unexpected']);
      // The customer is not silently charged; the business sees a shortfall.
      expect((await balanceOf(b, c.id)).balance).toBe(100n);
      expect(await totals(b)).toMatchObject({ suspense: -30n, world: -70n });
      expect((await b.outbox()).at(-1)).toMatchObject({
        type: 'outflow.unexpected',
        data: { kind: type, amount: '30', withdrawals_paused: true },
      });
      expect((await b.tenantNow()).withdrawalsPausedAt).not.toBeNull();
      expect(await b.ingest([event])).toEqual(['duplicate']);
    },
  );

  it('alert without pausing when the tenant opted out', async () => {
    const b = await Books.create(db);
    await updateTenant(db, b.tenant.id, { pauseOnAlert: false });
    const event = b.event({
      type: 'clawback',
      from: b.tenant.account,
      to: null,
      amount: 1n,
      spentNonces: [],
    });
    await b.ingest([event]);
    expect((await b.tenantNow()).withdrawalsPausedAt).toBeNull();
    expect((await b.outbox()).at(-1)).toMatchObject({
      type: 'outflow.unexpected',
      data: { withdrawals_paused: false },
    });
  });

  it('from the pool to itself are both an outflow and a deposit, and net to zero', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const event = b.event({
      from: b.tenant.account,
      to: b.tenant.account,
      toMuxedId: c.muxedId,
      amount: 10n,
      spentNonces: [],
    });
    expect(await b.ingest([event])).toEqual(['unexpected', 'credited']);
    expect(await totals(b)).toMatchObject({ customers: 110n, suspense: -10n, world: -100n });
  });
});

describe('opening balances', () => {
  it('are booked to suspense, and earlier events are not booked again', async () => {
    const b = await Books.create(db, { openingBalance: 500n });
    const c = await b.customer();
    expect(await totals(b)).toMatchObject({ suspense: 500n, world: -500n });
    const before = b.event({ amount: 5n, toMuxedId: c.muxedId, ledger: b.asset.openingLedger });
    const after = b.event({ amount: 7n, toMuxedId: c.muxedId });
    expect(await b.ingest([before, after])).toEqual(['ignored', 'credited']);
    expect(await ledgerTotalAt(db, b.tenant.id, b.asset.id, b.ledger)).toBe(507n);
  });

  it('rewind ingestion, and win against a page that was read before', async () => {
    const b = await Books.create(db);
    b.ledger = 2_000;
    await b.ingest([]);
    const stale = await getCursor(db, b.tenant.id, 'main');
    await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: 1_990,
      }),
    );
    expect((await getCursor(db, b.tenant.id, 'main')).ledgerSeq).toBe(1_990);
    const moved = await db.tx((tx) =>
      advanceCursor(tx, {
        tenantId: b.tenant.id,
        stream: 'main',
        from: stale.cursor,
        to: endOfLedgerCursor(2_001),
        ledgerSeq: 2_001,
        latestLedger: 2_001,
      }),
    );
    expect(moved).toBe(false);
  });
});

describe('reconciliation', () => {
  const run = (b: Books, onChain: bigint, ledgerSeq = b.ledger) =>
    recordReconciliation(db, b.asset, { onChain, ledgerSeq });

  it('compares both sides as of one ledger', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const at = b.ledger;
    await b.deposit(c, 11n);
    const w = await b.withdraw(c, 40n);
    const { nonce } = await b.attempt(w);
    await b.ingest([b.payoutEvent(w, nonce)]);

    expect(await ledgerTotalAt(db, b.tenant.id, b.asset.id, at - 1)).toBe(0n);
    expect(await run(b, 100n, at)).toMatchObject({ status: 'ok', difference: 0n });
    expect(await run(b, 111n, at + 1)).toMatchObject({ status: 'ok' });
    expect(await run(b, 71n)).toMatchObject({ status: 'ok', onChain: 71n, ledgerTotal: 71n });
  });

  it('is not disturbed by holds, transfers or assignments, which do not touch the chain', async () => {
    const b = await Books.create(db);
    const [x, y] = [await b.customer(), await b.customer()];
    await b.deposit(x, 100n);
    await b.deposit(null, 50n);
    await move(b, x.id, y.id, 10n);
    await b.withdraw(x, 20n);
    const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
    await db.tx((tx) =>
      assignSuspense(tx, b.tenant.id, { id: item!.id, customerId: y.id, actor: 'ops' }),
    );
    expect(await run(b, 150n)).toMatchObject({ status: 'ok' });
  });

  it('alerts and pauses on a new mismatch, not on every run', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const alerts = async () =>
      (await b.outbox()).filter((e) => e.type === 'reconciliation.mismatch');

    expect(await run(b, 99n)).toMatchObject({ status: 'mismatch', difference: -1n });
    expect(await alerts()).toMatchObject([
      { data: { on_chain: '99', ledger_total: '100', difference: '-1', withdrawals_paused: true } },
    ]);
    expect((await b.tenantNow()).withdrawalsPausedReason).toContain('mismatch of -1');

    await run(b, 99n);
    expect(await alerts()).toHaveLength(1);
    await run(b, 98n);
    expect(await alerts()).toHaveLength(2);
    expect(await run(b, 100n)).toMatchObject({ status: 'ok' });
    // Recovering does not resume payouts by itself: a human should look.
    expect((await b.tenantNow()).withdrawalsPausedAt).not.toBeNull();
    await run(b, 98n);
    expect(await alerts()).toHaveLength(3);
  });

  it('raises the alarm even while somebody is changing the tenant', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const tenants = 'UPDATE tenants SET name = name WHERE id = $1';
    let verdict: Promise<unknown> = Promise.resolve();
    await db.tx(async (tx) => {
      await tx.query(tenants, [b.tenant.id]);
      verdict = run(b, 99n);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await verdict).toMatchObject({ status: 'mismatch' });
    expect((await b.tenantNow()).withdrawalsPausedAt).not.toBeNull();
    // And while many do.
    const busy = new AbortController();
    const noise = Promise.all(
      Array.from({ length: 4 }, async () => {
        while (!busy.signal.aborted) await db.query(tenants, [b.tenant.id]);
      }),
    );
    for (const onChain of [98n, 97n, 96n]) {
      expect(await run(b, onChain)).toMatchObject({ status: 'mismatch' });
    }
    busy.abort();
    await noise;
    expect((await b.outbox()).filter((e) => e.type === 'reconciliation.mismatch')).toHaveLength(4);
  });

  it('is not fooled by an old answer that arrives late', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const before = b.ledger;
    await b.deposit(c, 11n);
    expect(await run(b, 100n)).toMatchObject({ status: 'mismatch', difference: -11n });
    expect(await run(b, 100n, before)).toMatchObject({ status: 'mismatch', ledgerSeq: b.ledger });
    expect((await latestReconciliations(db, b.tenant.id))[0]).toMatchObject({
      status: 'mismatch',
      ledgerSeq: b.ledger,
    });
    expect(await run(b, 111n)).toMatchObject({ status: 'ok' });
  });

  it('raises the alarm while somebody changes the tenant', async () => {
    const b = await Books.create(db);
    await b.deposit(await b.customer(), 100n);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const change = db.tx(async (tx) => {
      await tx.query(`UPDATE tenants SET name = 'Acme Ltd' WHERE id = $1`, [b.tenant.id]);
      await held;
    });
    const verdict = run(b, 99n);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await change;
    expect(await verdict).toMatchObject({ status: 'mismatch' });
    expect((await b.tenantNow()).withdrawalsPausedReason).toContain('mismatch of -1');
  });

  it('takes proofs back when it finds a mismatch', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n);
    await b.reconcile();
    expect(await b.backed(w)).toBe(true);
    b.ledger += 5;
    await b.ingest([], b.ledger);
    expect((await b.reconcile(-1n)).status).toBe('mismatch');
    expect(await b.backed(w)).toBe(false);

    // Resuming does not help, nor does proof from before.
    const resume = (options?: { despiteMismatch: boolean }) => b.resume(options);
    await expect(resume()).rejects.toMatchObject({
      code: 'books_mismatch',
      details: { assets: ['USDC'] },
    });
    expect(await resume({ despiteMismatch: true })).toBe(true);
    const sign = () =>
      db.tx((tx) =>
        beginAttempt(tx, {
          withdrawal: w,
          tip: b.ledger,
          signedLedger: b.ledger,
          expirationLedger: b.ledger + 60,
          func: 'func',
          auth: 'auth',
        }),
      );
    expect(await sign()).toBeNull();
    expect(await run(b, 100n, b.ledger - 1)).toMatchObject({ status: 'mismatch' });
    expect(await b.backed(w)).toBe(false);
    expect(await sign()).toBeNull();

    b.ledger += 1;
    await b.ingest([], b.ledger);
    await b.attempt(w);
    await expect(
      db.query('UPDATE books_proofs SET refuted_ledger = 0 WHERE tenant_id = $1', [b.tenant.id]),
    ).rejects.toThrow('only move forward');
    // Not even by whoever writes them, after ingestion was moved back.
    await db.query(`UPDATE ingest_cursor SET ledger_seq = 1000 WHERE tenant_id = $1`, [
      b.tenant.id,
    ]);
    const back = `UPDATE books_proofs SET ledger_seq = 1000, refuted_ledger = 1000
                   WHERE tenant_id = $1`;
    await expect(as('reconciler').query(back, [b.tenant.id])).rejects.toThrow('only move forward');
    await db.query(back, [b.tenant.id]);
  });

  it('keeps a mismatch from before anything was proven', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 100n);
    expect((await b.reconcile(-1n)).status).toBe('mismatch');
    await b.resume({ despiteMismatch: true });
    const w = await b.withdraw(c, 40n);
    expect(await b.backed(w)).toBe(false);
  });

  describe('by the reconciler', () => {
    /** An RPC that says how old it is, and that the pool is empty. */
    const look = (b: Books, tip: { ledger: number; age?: number | null }) => {
      const rpc = FakeRpc.of(b);
      rpc.ledger = tip.ledger;
      rpc.ageMs = tip.age === undefined ? 1_000 : tip.age;
      return reconciler(db, rpc).reconcileTenant(b.tenant.id);
    };
    const checks = async (b: Books) =>
      (await db.query('SELECT 1 FROM reconciliations WHERE tenant_id = $1', [b.tenant.id]))
        .rowCount;

    it.each([
      ['a chain that has stood still', { behind: 0, age: 600_000 }],
      ['a chain of which nobody says whether it does', { behind: 0, age: null }],
      ['a ledger long before the one that was ingested', { behind: 100 }],
    ])('is not satisfied by %s', async (_, { behind, ...tip }) => {
      const b = await Books.create(db);
      b.ledger += 200;
      await b.ingest([], b.ledger);
      const ledger = b.ledger - behind;
      const [result] = await look(b, { ledger, ...tip });
      expect(result).toMatchObject({ status: 'stale' });
      expect(await checks(b)).toBe(0);
      expect(
        (await db.query('SELECT 1 FROM books_proofs WHERE tenant_id = $1', [b.tenant.id])).rowCount,
      ).toBe(0);
      // Bad news counts, however old.
      await owner.query('UPDATE event_audits SET ledger_seq = $2 WHERE asset_id = $1', [
        b.asset.id,
        ledger - 2,
      ]);
      const c = await b.customer();
      const event = b.event({ amount: 5n, toMuxedId: c.muxedId, ledger: ledger - 1 });
      await b.ingest([event]);
      const [bad] = await look(b, { ledger, ...tip });
      expect(bad).toMatchObject({
        status: 'mismatch',
        difference: -5n,
        detail: { events: [{ what: 'not_on_chain', event_id: event.id }] },
      });
    });

    it('is satisfied by a recent one', async () => {
      const b = await Books.create(db);
      b.ledger += 200;
      await b.ingest([], b.ledger);
      const [result] = await look(b, { ledger: b.ledger - 20 });
      expect(result).toMatchObject({ status: 'ok', ledgerSeq: b.ledger - 20 });
      expect(await checks(b)).toBe(1);
    });
  });
});

describe('ingestion', () => {
  it('does not deadlock with transfers and payouts among the same customers', async () => {
    const b = await Books.create(db);
    const customers: Customer[] = [];
    for (let i = 0; i < 6; i++) customers.push(await b.customer());
    for (const c of customers) await b.deposit(c, 10_000n);
    const before = await deadlocks();
    const stop = new AbortController();
    const pick = () => customers[Math.floor(Math.random() * customers.length)]!;
    const noise = Promise.all(
      Array.from({ length: 6 }, async () => {
        while (!stop.signal.aborted) {
          const [x, y] = [pick(), pick()];
          if (x.id !== y.id) await move(b, x.id, y.id, 1n);
          const w = await b.withdraw(pick(), 1n);
          await b.fail(w);
        }
      }),
    );
    const sink = ledgerSink(db, b.tenant.id);
    for (let batch = 0; batch < 12; batch++) {
      const ledger = 2_000 + batch;
      const events = Array.from({ length: 40 }, () =>
        b.event({ amount: 1n, toMuxedId: pick().muxedId, ledger }),
      );
      const { cursor, tokens } = await sink.target();
      await db.query('UPDATE ingest_cursor SET latest_ledger = $2 WHERE tenant_id = $1', [
        b.tenant.id,
        ledger,
      ]);
      const to = endOfLedgerCursor(ledger);
      await sink.commit({ from: cursor, to, ledger, latestLedger: ledger, tokens, events });
    }
    stop.abort();
    await noise;
    expect(await deadlocks()).toBe(before);
    expect((await totals(b)).customers).toBe(60_000n + 480n);
  }, 60_000);

  async function deadlocks(): Promise<number> {
    await new Promise((resolve) => setTimeout(resolve, 1_100)); // statistics are not immediate
    const { rows } = await db.query<{ deadlocks: string }>(
      'SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()',
    );
    return Number(rows[0]!.deadlocks);
  }

  it('does not pass over a token that was listed while it was reading', async () => {
    const b = await Books.create(db);
    const sink = ledgerSink(db, b.tenant.id);
    const { cursor, tokens } = await sink.target();
    // A page is read. Before it is stored, a second asset is listed, at a later ledger than
    // ingestion has reached, so that the cursor stays where it is.
    const other = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: b.ledger + 2,
      }),
    );
    expect((await sink.target()).cursor).toBe(cursor);
    const page = (looked: string[]) => ({
      from: cursor,
      to: endOfLedgerCursor(b.ledger + 10),
      ledger: b.ledger + 10,
      latestLedger: b.ledger + 10,
      tokens: looked,
      events: [],
    });
    expect(await sink.commit(page(tokens))).toBe(false);
    expect((await sink.target()).cursor).toBe(cursor);
    expect(await sink.commit(page([...tokens, other.contract]))).toBe(true);
  });

  it('does not lose ledgers when two first assets are listed at once', async () => {
    const fresh = await db.tx((tx) =>
      createTenant(tx, { name: 'New', account: contractId(), startLedger: 500 }),
    );
    const add = (tx: Tx, openingLedger: number) =>
      createAsset(tx, {
        tenantId: fresh.id,
        contract: contractId(),
        code: 'A',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger,
      });
    // The second one starts before the first one is there to be seen.
    let second: Promise<unknown> = Promise.resolve();
    await db.tx(async (tx) => {
      await add(tx, 1_000);
      second = db.tx((other) => add(other, 1_010));
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await second;
    expect((await getCursor(db, fresh.id, 'main')).ledgerSeq).toBe(1_000);
  });

  it('remembers what was sent in tokens that are not listed, but not all of it', async () => {
    const b = await Books.create(db);
    const sink = unlistedSink(db, b.tenant.id);
    const token = contractId();
    const c = await b.customer();
    const commit = async (events: PoolEvent[]) => {
      // (What is listed is followed as well.)
      await db.query(
        `UPDATE ingest_cursor SET advanced_at = now() - interval '1 hour' WHERE tenant_id = $1`,
        [b.tenant.id],
      );
      await b.ingest([]);
      const { cursor } = await sink.target();
      const to = endOfLedgerCursor(b.ledger);
      await sink.commit({
        from: cursor,
        to,
        ledger: b.ledger,
        latestLedger: b.ledger,
        tokens: [],
        events,
      });
    };
    const mistake = b.event({ amount: 25n, toMuxedId: c.muxedId, token, asset: 'USDT:G' });
    const rude = b.event({ amount: -1n, token: contractId(), asset: 'a\0\ud800b' });
    // Of a token that is listed, nothing is kept here.
    await commit([mistake, rude, b.event({ amount: 1n })]);
    expect(await listIgnored(db, b.tenant.id, { limit: 10, txHash: mistake.txHash })).toMatchObject(
      [{ token, asset: 'USDT:G', amount: 25n, muxedId: c.muxedId, from: mistake.from }],
    );
    expect(await listIgnored(db, b.tenant.id, { limit: 10 })).toHaveLength(2);
    expect((await listUnlisted(db, b.tenant.id, 10)).map((u) => u.events)).toEqual([1, 1]);

    // A flood of one token leaves the others alone.
    const spam = contractId();
    for (let i = 0; i < 3; i++) {
      await commit(Array.from({ length: 60 }, () => b.event({ amount: 1n, token: spam })));
    }
    const kept = await listIgnored(db, b.tenant.id, { limit: 1_000 });
    expect(kept.filter((e) => e.token === spam)).toHaveLength(20);
    expect(kept.filter((e) => e.token === token)).toHaveLength(1);
    expect((await listUnlisted(db, b.tenant.id, 10)).find((u) => u.token === spam)!.events).toBe(
      180,
    );
    // An RPC that claims ledgers to come moves nothing.
    const { cursor } = await sink.target();
    const far = b.ledger + 5_000;
    const claim = { from: cursor, to: endOfLedgerCursor(far), ledger: far, latestLedger: far };
    await expect(sink.commit({ ...claim, tokens: [], events: [] })).rejects.toThrow(
      'cannot have closed yet',
    );
    expect((await sink.target()).cursor).toBe(cursor);
  });

  it('reports the same things under the same IDs after a restore', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    const credited = b.event({ amount: 5n, toMuxedId: c.muxedId });
    const stray = b.event({ amount: 6n });
    const outflow = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 1n,
      spentNonces: [],
    });
    const report = async (last = false) => {
      const ids: string[] = [];
      await db
        .tx(async (tx) => {
          for (const event of [credited, stray, outflow]) {
            await bookEvent(tx, b.tenant, b.asset, event);
          }
          const { rows } = await tx.query<{ event_id: string }>(
            'SELECT event_id FROM outbox WHERE tenant_id = $1 ORDER BY id',
            [b.tenant.id],
          );
          ids.push(...rows.map((r) => r.event_id));
          if (!last) throw new Error('restored');
        })
        .catch(() => {});
      return ids;
    };
    const first = await report();
    expect(first).toHaveLength(3);
    expect(new Set(first).size).toBe(3);
    for (const id of first) expect(id).toMatch(/^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await report(true)).toEqual(first);

    // Nor does the number of a suspense item pass to another deposit.
    const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
    expect(item!.id).toBe(stray.id);
    expect((await b.outbox())[1]!.data['suspense_id']).toBe(stray.id);
    // Another business that saw the same event reports it under an ID of its own.
    const other = await Books.create(db);
    await db.tx((tx) =>
      bookEvent(tx, other.tenant, other.asset, {
        ...stray,
        to: other.tenant.account,
        token: other.asset.contract,
      }),
    );
    const { rows } = await db.query<{ event_id: string }>(
      'SELECT event_id FROM outbox WHERE tenant_id = $1',
      [other.tenant.id],
    );
    expect(first).not.toContain(rows[0]!.event_id);
  });

  it('does not follow an RPC into the future', async () => {
    const b = await Books.create(db);
    const sink = ledgerSink(db, b.tenant.id);
    const advance = async (ledger: number, latestLedger = ledger) => {
      const { cursor, tokens } = await sink.target();
      const to = endOfLedgerCursor(ledger);
      return sink.commit({ from: cursor, to, ledger, latestLedger, tokens, events: [] });
    };
    expect(await advance(1_010)).toBe(true);
    expect(await advance(1_011)).toBe(true);
    // Another network, or somebody who makes things up.
    await expect(advance(60_000_000)).rejects.toThrow('cannot have closed yet');
    await expect(advance(1_100)).rejects.toThrow('cannot have closed yet');
    // More than there is.
    await expect(advance(1_013, 1_012)).rejects.toThrow('and served 1013');
    expect((await getCursor(db, b.tenant.id, 'main')).ledgerSeq).toBe(1_011);
    expect(await advance(1_013)).toBe(true);

    // After an outage there is more to read.
    await db.query(
      `UPDATE ingest_cursor SET advanced_at = now() - interval '1 day' WHERE tenant_id = $1`,
      [b.tenant.id],
    );
    expect(await advance(1_013 + 17_280)).toBe(true);
  });

  describe('by an RPC that is ahead of time', () => {
    const poll = async (b: Books, ledger: number) => {
      const sink = ledgerSink(db, b.tenant.id);
      const { cursor, tokens } = await sink.target();
      const to = endOfLedgerCursor(ledger);
      return sink.commit({ from: cursor, to, ledger, latestLedger: ledger, tokens, events: [] });
    };
    const reached = async (b: Books) => (await getCursor(db, b.tenant.id, 'main')).ledgerSeq;

    it('does not follow it, not even in small steps', async () => {
      const b = await Books.create(db);
      let claimed = 1_000;
      const run = async () => {
        for (;;) {
          claimed += 5;
          await poll(b, claimed);
        }
      };
      await expect(run()).rejects.toThrow('cannot have closed yet');
      // As much as it takes to be wrong for a moment, and the time that has passed.
      expect(await reached(b)).toBeLessThan(1_050);
      // What was not used of an hour is not saved up.
      await db.query(
        `UPDATE ingest_cursor SET advanced_at = now() - interval '1 hour' WHERE tenant_id = $1`,
        [b.tenant.id],
      );
      claimed = await reached(b);
      expect(await poll(b, claimed + 700)).toBe(true);
      await expect(poll(b, claimed + 760)).rejects.toThrow('cannot have closed yet');
    });

    it('does not follow it from the very first page', async () => {
      const b = await Books.create(db);
      await expect(poll(b, 5_000)).rejects.toThrow('cannot have closed yet');
    });

    it('can be brought back, with everything that was found in the meantime', async () => {
      const b = await Books.create(db);
      const c = await b.customer();
      await b.deposit(c, 1_000n);
      const tip = b.ledger;
      const inTheFuture = async (status: 'ok' | 'mismatch') => {
        await db.query(`UPDATE ingest_cursor SET latest_ledger = 99000 WHERE tenant_id = $1`, [
          b.tenant.id,
        ]);
        await poll(b, 99_000);
        b.ledger = 99_000;
        expect((await b.reconcile(status === 'ok' ? 0n : -1n)).status).toBe(status);
        // An operator notices.
        expect(await db.tx((tx) => rewindCursor(tx, b.tenant.id, tip, tip))).toBe(true);
        b.ledger = tip;
      };
      await inTheFuture('ok');
      // What was proven about a time that has not come proves nothing.
      const w = await b.withdraw(c, 10n);
      expect(w.requestedLedger).toBe(tip);
      expect(await b.backed(w)).toBe(true); // through `tip`, which was looked at
      b.ledger += 1;
      await poll(b, b.ledger);
      const later = await b.withdraw(c, 10n);
      expect(await b.backed(later)).toBe(false);
      expect((await b.reconcile()).status).toBe('ok');
      expect(await b.backed(later)).toBe(true);
      expect((await b.reconcile(-1n)).status).toBe('mismatch');
      expect(await b.backed(later)).toBe(false);
      await expect(b.resume()).rejects.toMatchObject({ code: 'books_mismatch' });

      await inTheFuture('mismatch');
      // Nor does it refute anything that is found from now on.
      for (let i = 0; i < 2; i++) {
        b.ledger += 1;
        await poll(b, b.ledger);
        expect(await b.reconcile()).toMatchObject({ status: 'ok', ledgerSeq: b.ledger });
      }
      expect(await b.backed(later)).toBe(true);
      expect(await b.resume()).toBe(true);
      // And nobody can claim the future again.
      await expect(poll(b, 50_000)).rejects.toThrow('cannot have closed yet');
    });

    it('is not thrown off by a clock that was set back', async () => {
      const b = await Books.create(db);
      await poll(b, 1_001);
      // What the old primary wrote, seen from the new one.
      await db.query(
        `UPDATE ingest_cursor SET advanced_at = now() + interval '1 hour' WHERE tenant_id = $1`,
        [b.tenant.id],
      );
      expect(await poll(b, 1_001)).toBe(true);
      expect(await poll(b, 1_002)).toBe(true);
    });
  });

  it('is not thrown off by a source that is behind', async () => {
    const b = await Books.create(db);
    const sink = ledgerSink(db, b.tenant.id);
    const poll = async (ledger: number, latestLedger: number, latestClosedAt: Date) => {
      const { cursor, tokens } = await sink.target();
      const to = endOfLedgerCursor(ledger);
      const done = { from: cursor, to, ledger, latestLedger, latestClosedAt, tokens, events: [] };
      expect(await sink.commit(done)).toBe(true);
      return getCursor(db, b.tenant.id, 'main');
    };
    const now = new Date('2026-11-29T12:00:00Z');
    await poll(1_001, 1_019, now);
    // History comes from somewhere else, and that is far behind.
    const behind = await poll(1_002, 1_005, new Date('2026-11-29T11:00:00Z'));
    expect(behind).toMatchObject({ latestLedger: 1_019, latestClosedAt: now });
    // The first one is asked again, some seconds later. Nothing is wrong.
    await db.query(
      `UPDATE ingest_cursor SET advanced_at = advanced_at - interval '10 seconds'
        WHERE tenant_id = $1`,
      [b.tenant.id],
    );
    const back = await poll(1_003, 1_030, new Date('2026-11-29T12:00:10Z'));
    expect(back.latestLedger).toBe(1_030);
  });

  it('remembers when the chain last moved', async () => {
    const b = await Books.create(db);
    const sink = ledgerSink(db, b.tenant.id);
    const poll = async (latestLedger: number, latestClosedAt: Date) => {
      const { cursor, tokens } = await sink.target();
      const to = endOfLedgerCursor(latestLedger);
      await sink.commit({
        from: cursor,
        to,
        ledger: latestLedger,
        latestLedger,
        latestClosedAt,
        tokens,
        events: [],
      });
      return getCursor(db, b.tenant.id, 'main');
    };
    const closed = new Date('2026-11-29T12:00:00Z');
    const first = await poll(1_010, closed);
    expect(first).toMatchObject({ latestLedger: 1_010, latestClosedAt: closed });
    const second = await poll(1_010, closed);
    expect(second.advancedAt).toEqual(first.advancedAt);
    expect(second.polledAt!.getTime()).toBeGreaterThanOrEqual(first.polledAt!.getTime());
    const third = await poll(1_011, new Date('2026-11-29T12:00:05Z'));
    expect(third.advancedAt!.getTime()).toBeGreaterThan(first.advancedAt!.getTime());
  });
});

describe('fees', () => {
  it('are collected on success and can be moved to a customer', async () => {
    const b = await Books.create(db);
    const [c, treasury] = [await b.customer(), await b.customer('treasury')];
    await b.deposit(c, 100n);
    const w = await b.withdraw(c, 40n, { fee: 5n });
    const { nonce } = await b.attempt(w);
    await b.ingest([b.payoutEvent(w, nonce)]);
    await expect(move(b, FEES, treasury.id, 6n)).rejects.toMatchObject({
      code: 'insufficient_funds',
    });
    expect(await move(b, FEES, treasury.id, 5n)).toMatchObject({ fromCustomerId: null });
    expect(await totals(b)).toMatchObject({ fees: 0n, customers: 60n });
  });
});

describe('idempotency', () => {
  const request = (b: Books, key: string, body: unknown = { a: 1, b: 2 }) => ({
    tenantId: b.tenant.id,
    key,
    route: 'POST /v1/customers',
    method: 'POST',
    path: '/v1/customers',
    body,
  });

  it('runs a mutation once and replays the response, even when racing', async () => {
    const b = await Books.create(db);
    let runs = 0;
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        idempotent(db, request(b, 'k'), async (tx) => {
          runs += 1;
          const c = await createCustomer(tx, b.tenant.id, 'once');
          return { status: 201, body: { id: c.id } };
        }),
      ),
    );
    expect(runs).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => JSON.stringify(r.body))).size).toBe(1);
  });

  it('refuses a different request under the same key, but not a reordered one', async () => {
    const b = await Books.create(db);
    const ok = async () => ({ status: 200, body: {} });
    await idempotent(db, request(b, 'k'), ok);
    await expect(idempotent(db, request(b, 'k', { a: 1, b: 3 }), ok)).rejects.toMatchObject({
      code: 'idempotency_key_reused',
    });
    await expect(
      idempotent(db, { ...request(b, 'k'), path: '/v1/transfers' }, ok),
    ).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    expect((await idempotent(db, request(b, 'k', { b: 2, a: 1 }), ok)).replayed).toBe(true);
    // Keys belong to a tenant and an endpoint.
    const other = await Books.create(db);
    expect((await idempotent(db, request(other, 'k'), ok)).replayed).toBe(false);
    const elsewhere = { ...request(b, 'k'), route: 'POST /v1/transfers' };
    expect((await idempotent(db, elsewhere, ok)).replayed).toBe(false);
    // Those from before that was so apply everywhere. There are no new ones of that kind.
    const everywhere = (as: Database) =>
      as.query(
        `INSERT INTO idempotency_keys
           (tenant_id, key, route, request_hash, response_status, response_body)
         SELECT tenant_id, 'old', '', request_hash, response_status, response_body
           FROM idempotency_keys WHERE tenant_id = $1 AND key = 'k'`,
        [other.tenant.id],
      );
    await expect(everywhere(db)).rejects.toThrow('idempotency_keys_route');
    await owner.query('ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_route');
    await everywhere(db);
    await owner.query(
      `ALTER TABLE idempotency_keys
         ADD CONSTRAINT idempotency_keys_route CHECK (route <> '') NOT VALID`,
    );
    expect((await idempotent(db, request(other, 'old'), ok)).replayed).toBe(true);
    await expect(
      idempotent(db, { ...request(other, 'old', { c: 1 }), route: 'POST /v1/transfers' }, ok),
    ).rejects.toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('cannot be made to wait for the locks of services', async () => {
    const b = await Books.create(db);
    // Whoever holds every lock a service could hold (there are 2^64).
    await db.tryLock('muxledger:ingestor', async () => {
      const { rows } = await db.query<{ locktype: string; objsubid: number }>(
        `SELECT locktype, objsubid FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1`,
      );
      expect(rows.length).toBeGreaterThan(0);
      let mine: unknown[] = [];
      await idempotent(db, request(b, 'k'), async (tx) => {
        mine = (
          await tx.query(
            `SELECT objsubid FROM pg_locks
              WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
          )
        ).rows;
        return { status: 200, body: {} };
      });
      // A space of its own.
      expect(mine).toEqual([{ objsubid: 2 }]);
    });
  });

  it('forgets a mutation that was refused', async () => {
    const b = await Books.create(db);
    await expect(
      idempotent(db, request(b, 'k'), async (tx) => {
        await createCustomer(tx, b.tenant.id, 'rolled-back');
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    const retry = await idempotent(db, request(b, 'k'), async (tx) => {
      await createCustomer(tx, b.tenant.id, 'rolled-back');
      return { status: 201, body: {} };
    });
    expect(retry.replayed).toBe(false);
  });
});

describe('adjustments', () => {
  const fix = (b: Books, from: string, to: string, amount: bigint, about?: string) =>
    db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: b.asset.id,
        from,
        to,
        amount,
        reason: 'INC-1',
        actor: 'cli:ops',
        ...(about && { for: about }),
      }),
    );
  const refused = { code: 'insufficient_funds' };

  it('give an opening balance its owners', async () => {
    const b = await Books.create(db, { openingBalance: 100n });
    const c = await b.customer();
    const { txnId } = await fix(b, 'suspense', c.id, 70n);
    await fix(b, 'suspense', 'fees', 30n);
    await expect(fix(b, 'suspense', c.id, 1n)).rejects.toMatchObject(refused);
    expect(await totals(b)).toMatchObject({ customers: 70n, suspense: 0n, fees: 30n });

    // A new entry, announced nowhere but on the record.
    const [entry] = await customerEntries(db, b.tenant.id, c.id, { limit: 1 });
    expect(entry).toMatchObject({ reason: 'adjust', amount: 70n, txnId, ledgerSeq: null });
    const { rows } = await db.query(
      `SELECT actor, action, detail FROM audit_log WHERE tenant_id = $1 AND target = $2`,
      [b.tenant.id, txnId],
    );
    expect(rows).toEqual([
      {
        actor: 'cli:ops',
        action: 'ledger.adjusted',
        detail: {
          asset: 'USDC',
          asset_contract: b.asset.contract,
          from: 'suspense',
          to: c.id,
          amount: '70',
          reason: 'INC-1',
        },
      },
    ]);
    // What the pool should hold is none of its business.
    expect(await ledgerTotalAt(db, b.tenant.id, b.asset.id, b.ledger)).toBe(100n);
  });

  it('settle the shortfall after a clawback', async () => {
    const b = await Books.create(db);
    const [c, waiting] = [await b.customer(), 25n];
    await b.deposit(c, 100n);
    await b.deposit(null, waiting);
    const event = b.event({
      type: 'clawback',
      from: b.tenant.account,
      to: null,
      amount: 40n,
      spentNonces: [],
    });
    await b.ingest([event]);
    expect(await totals(b)).toMatchObject({ customers: 100n, suspense: waiting - 40n });

    await expect(fix(b, c.id, 'suspense', 101n)).rejects.toMatchObject(refused);
    // Nobody bears anything by accident.
    await expect(fix(b, c.id, 'suspense', 40n)).rejects.toThrow('say which event this is for');
    await fix(b, c.id, 'suspense', 40n, event.id);
    expect(await balanceOf(b, c.id)).toMatchObject({ balance: 60n });
    expect(await totals(b)).toMatchObject({ customers: 60n, suspense: waiting });
    expect((await b.reconcile()).status).toBe('ok');

    // The rest of suspense belongs to whoever sent it, and can still be assigned.
    await expect(fix(b, 'suspense', 'fees', 1n)).rejects.toMatchObject(refused);
    const [item] = await listSuspense(db, b.tenant.id, { limit: 1, status: 'open' });
    await db.tx((tx) =>
      assignSuspense(tx, b.tenant.id, { id: item!.id, customerId: c.id, actor: 'ops' }),
    );
    expect(await totals(b)).toMatchObject({ customers: 85n, suspense: 0n });
  });

  it('never touch what is held, nor overdraw anyone', async () => {
    const b = await Books.create(db);
    const [c, other] = [await b.customer(), await b.customer()];
    await b.deposit(c, 100n);
    await b.withdraw(c, 90n);
    await expect(fix(b, c.id, other.id, 11n)).rejects.toMatchObject(refused);
    await expect(fix(b, 'fees', c.id, 1n)).rejects.toMatchObject(refused);
    await expect(fix(b, c.id, c.id, 1n)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(fix(b, c.id, 'world', 1n)).rejects.toMatchObject({ code: 'customer_not_found' });
    await fix(b, c.id, other.id, 10n);
    const racing = await Promise.allSettled(
      Array.from({ length: 5 }, () => fix(b, other.id, 'fees', 3n)),
    );
    expect(racing.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
  });

  it('cannot reach another tenant', async () => {
    const [a, b] = [await Books.create(db), await Books.create(db)];
    const [mine, theirs] = [await a.customer(), await b.customer()];
    await a.deposit(mine, 10n);
    await expect(fix(a, mine.id, theirs.id, 1n)).rejects.toMatchObject({
      code: 'customer_not_found',
    });
  });
});

describe('outbox', () => {
  const box = new SecretBox('00'.repeat(32));

  it('is not leased without a webhook, then leased once, then again after a crash', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 1n);
    const lease = async () =>
      (await leaseOutbox(db, { limit: 100, leaseSeconds: 60 })).filter(
        (i) => i.tenantId === b.tenant.id,
      );
    expect(await lease()).toEqual([]);

    await setWebhook(db, box, b.tenant.id, { url: 'https://example.com/hook' });
    const batches = await Promise.all([lease(), lease(), lease()]);
    expect(batches.flat()).toHaveLength(1);
    expect(await lease()).toEqual([]);
    // The dispatcher holding the lease died.
    await db.query(
      `UPDATE outbox SET lease_until = now() - interval '1 second' WHERE tenant_id = $1`,
      [b.tenant.id],
    );
    const [item] = await lease();
    expect(item).toMatchObject({ attempts: 2, event: { type: 'deposit.credited' } });
    expect(await lease()).toEqual([]);

    await markAttemptFailed(db, item!.id, { status: 500, error: 'HTTP 500', retryInSeconds: 0 });
    const [retry] = await lease();
    expect(retry!.event.id).toBe(item!.event.id);
    await markDelivered(db, retry!.id, 200);
    expect(await lease()).toEqual([]);

    expect(await redeliver(db, b.tenant.id, retry!.event.id)).toBe(true);
    expect(await lease()).toHaveLength(1);
    expect(await redeliver(db, b.tenant.id, 'evt_nope')).toBe(false);
  });

  it('gives up for good when told to', async () => {
    const b = await Books.create(db);
    const c = await b.customer();
    await b.deposit(c, 1n);
    await setWebhook(db, box, b.tenant.id, { url: 'https://example.com/hook' });
    const lease = async () =>
      (await leaseOutbox(db, { limit: 100, leaseSeconds: 60 })).filter(
        (i) => i.tenantId === b.tenant.id,
      );
    const [item] = await lease();
    await markAttemptFailed(db, item!.id, { status: null, error: 'gone', retryInSeconds: null });
    expect(await lease()).toEqual([]);
  });

  it('keeps signing with the old secret during rotation', async () => {
    const b = await Books.create(db);
    const url = 'https://example.com/hook';
    const decode = (s: string) => Buffer.from(s.replace('whsec_', ''), 'base64url');
    const first = await setWebhook(db, box, b.tenant.id, { url });
    expect((await webhookSecrets(db, box, b.tenant.id)).secrets).toEqual([decode(first)]);
    const second = await setWebhook(db, box, b.tenant.id, { overlapHours: 1 });
    expect(await webhookSecrets(db, box, b.tenant.id)).toEqual({
      url,
      secrets: [decode(second), decode(first)],
    });
    const third = await setWebhook(db, box, b.tenant.id, { overlapHours: 0 });
    expect((await webhookSecrets(db, box, b.tenant.id)).secrets).toEqual([decode(third)]);
    // Sealed at rest, and bound to the tenant.
    const { rows } = await db.query<{ webhook_secret: Buffer }>(
      'SELECT webhook_secret FROM tenants WHERE id = $1',
      [b.tenant.id],
    );
    expect(rows[0]!.webhook_secret.includes(decode(third))).toBe(false);
    expect(() => box.open(rows[0]!.webhook_secret, 'webhook-secret:someone-else')).toThrow();
  });
});

describe('API keys', () => {
  it('are stored hashed, scoped and revocable', async () => {
    const b = await Books.create(db);
    const { id, key } = await createApiKey(db, {
      tenantId: b.tenant.id,
      name: 'backend',
      scopes: ['read'],
    });
    expect(await authenticate(db, key)).toMatchObject({ tenantId: b.tenant.id, scopes: ['read'] });
    const { rows } = await db.query('SELECT * FROM api_keys WHERE id = $1', [id]);
    expect(JSON.stringify(rows[0])).not.toContain(key);
    for (const wrong of ['', 'mxl_', `${key}x`, key.slice(0, -1), key.toUpperCase()]) {
      expect(await authenticate(db, wrong)).toBeNull();
    }
    expect(await revokeApiKey(db, b.tenant.id, id)).toBe(true);
    expect(await authenticate(db, key)).toBeNull();
    await expect(
      createApiKey(db, { tenantId: b.tenant.id, name: 'x', scopes: ['admin' as never] }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('assets', () => {
  it('resolve by ID, contract, CODE:ISSUER and unambiguous code', async () => {
    const b = await Books.create(db);
    const find = (ref: string) => resolveAsset(db, b.tenant.id, ref);
    for (const ref of [b.asset.id, b.asset.contract, 'USDC', `USDC:${b.asset.issuer}`]) {
      expect((await find(ref)).id).toBe(b.asset.id);
    }
    for (const ref of ['EURC', `USDC:${accountAddress()}`, '', contractId()]) {
      await expect(find(ref)).rejects.toMatchObject({ code: 'asset_not_found' });
    }
    await db.tx((tx) =>
      createAsset(tx, {
        tenantId: b.tenant.id,
        contract: contractId(),
        code: 'USDC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: 1_000,
      }),
    );
    await expect(find('USDC')).rejects.toMatchObject({ code: 'asset_ambiguous' });
    expect((await find(`USDC:${b.asset.issuer}`)).id).toBe(b.asset.id);
  });
});

describe('amounts', () => {
  it.each(['1', '250000000', '170141183460469231731687303715884105727'])('accept %s', (text) => {
    expect(parseAmount(text)).toBe(BigInt(text));
  });

  it.each([
    '0',
    '-1',
    '+1',
    '01',
    '1.0',
    '1e3',
    '0x10',
    ' 1',
    '1 ',
    '',
    '1_000',
    '１',
    '170141183460469231731687303715884105728',
    '9'.repeat(40),
    1,
    1n,
    null,
    undefined,
    {},
    ['1'],
  ])('reject %s', (value) => {
    expect(() => parseAmount(value as never)).toThrow();
  });
});

describe('tenants', () => {
  it('need a contract address and cannot share one', async () => {
    const account = contractId();
    const make = (a: string) =>
      db.tx((tx) => createTenant(tx, { name: 'x', account: a, startLedger: 1 }));
    await make(account);
    await expect(make(account)).rejects.toMatchObject({ code: '23505' });
    await expect(make(accountAddress())).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
