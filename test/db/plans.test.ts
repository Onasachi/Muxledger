/**
 * Plans inside triggers are made once per connection, when tables are still small, and kept.
 * They have to be good ones when tables are not small any more.
 */
import {
  assignSuspense,
  bookedElsewhere,
  Database,
  failWithdrawal,
  listLosses,
  transfer,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase } from '../helpers/db.js';
import { Books } from '../helpers/fixtures.js';

let owner: Database;
/** One connection, and so one set of plans. */
let db: Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  const created = await createDatabase(inject('databaseUrl'));
  owner = created.owner;
  db = new Database({ connectionString: created.url, max: 1 });
  drop = async () => {
    await db.close();
    await created.drop();
  };
});
afterAll(() => drop());

const MANY = 3_000;

it('what an operation reads does not depend on how much there is', async () => {
  // As far as Postgres knows, every table is empty, and stays so: nobody analyzes them.
  await owner.query('ANALYZE');
  for (const table of [
    'ledger_entries',
    'ledger_accounts',
    'chain_events',
    'customers',
    'withdrawals',
    'withdrawal_attempts',
    'transfers',
    'audit_log',
    'outbox',
  ]) {
    await owner.query(`ALTER TABLE ${table} SET (autovacuum_enabled = off)`);
  }
  const b = await Books.create(db);
  await db.query('UPDATE tenants SET pause_on_alert = false');
  const [c, d] = [await b.customer(), await b.customer()];
  /** Each kind of operation, with the rows that it reads. */
  const reads = new Map<string, number>();
  const measure = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const before = await rowsRead();
    const result = await work();
    reads.set(name, (await rowsRead()) - before);
    return result;
  };
  const rowsRead = async () => {
    await db.query('SELECT pg_stat_force_next_flush()');
    const { rows } = await db.query<{ n: string }>(
      `SELECT sum(seq_tup_read + idx_tup_fetch) AS n FROM pg_stat_user_tables
        WHERE relname IN ('ledger_entries','ledger_accounts','chain_events','customers',
                          'withdrawals','withdrawal_attempts','transfers')`,
    );
    return Number(rows[0]!.n);
  };
  const operations = async () => {
    await measure('deposit', () => b.deposit(c, 100n));
    const stray = await measure('suspense', () => b.deposit(null, 10n));
    await measure('assignment', () =>
      db.tx((tx) =>
        assignSuspense(tx, b.tenant.id, { id: stray.id, customerId: c.id, actor: 'x' }),
      ),
    );
    await measure('transfer', () =>
      db.tx((tx) =>
        transfer(tx, b.tenant.id, { from: c.id, to: d.id, asset: b.asset.id, amount: 1n }),
      ),
    );
    const w = await measure('payout request', () => b.withdraw(c, 5n, { fee: 1n }));
    await measure('signature', () => b.attempt(w));
    await measure('settlement', () => b.ingest([b.payoutEvent(w as Withdrawal, w.nonce)]));
    const given = await b.withdraw(c, 1n);
    await measure('failure', () =>
      db.tx((tx) =>
        failWithdrawal(
          tx,
          given.id,
          { code: 'x', message: 'x' },
          {
            unspentAt: b.ledger,
            signatureLedgers: 0,
          },
        ),
      ),
    );
    const wrong = await b.deposit(d, 3n);
    const said = { reason: 'x', actor: 'x' };
    const undo = (eventId: string, direction: 'in' | 'out', madeIn: string | null = null) =>
      db.tx((tx) => voidEvent(tx, b.tenant.id, { eventId, direction, madeIn, ...said }));
    await measure('void', () => undo(wrong.id, 'in'));
    await measure('what is owed', () => listLosses(db, b.tenant.id));
    // Said to have been made, and really made in something that was booked as something else.
    const paid = await b.withdraw(c, 2n);
    const [lie, real] = [b.payoutEvent(paid, paid.nonce), b.payoutEvent(paid, paid.nonce)];
    await b.ingest([lie, real]);
    await measure('reopening', async () => {
      expect(await bookedElsewhere(db, paid)).toBe(real.id);
      expect(await undo(lie.id, 'out', real.id)).toMatchObject({ madeIn: real.id });
    });
  };
  // Enough times for plans to be kept.
  for (let i = 0; i < 8; i++) await operations();
  const small = new Map(reads);

  const { rows } = await owner.query<{ id: string }>(
    `SELECT id FROM ledger_accounts WHERE tenant_id = $1 AND kind = 'world'`,
    [b.tenant.id],
  );
  const bulk = (n: number) =>
    db.query(
      `DO $$ DECLARE r RECORD; e BIGINT; t UUID; BEGIN
         SELECT a.id, a.asset_id, a.tenant_id, c.id AS customer, c.muxed_id INTO r
           FROM ledger_accounts a JOIN customers c ON c.id = a.customer_id
          WHERE c.id = '${c.id}';
         FOR n IN 1..${n} LOOP
           t := gen_random_uuid();
           INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
             op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, to_muxed_id,
             closed_at, status, customer_id)
           VALUES (r.tenant_id, lpad(((${b.ledger + 1}::bigint << 32) | (n << 12))::text, 19, '0')
             || '-0000000000', 'in', 'transfer', ${b.ledger + 1}, 'bulk' || n, 0, 0,
             '${b.asset.contract}', r.asset_id, 'G', 'C', 1, r.muxed_id, now(), 'credited',
             r.customer) RETURNING id INTO e;
           INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id, ledger_seq)
           VALUES (r.tenant_id, t, '${rows[0]!.id}', -1, 0, 'deposit', 'chain_event', e::text,
                   ${b.ledger + 1});
           INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id, ledger_seq)
           VALUES (r.tenant_id, t, r.id, 1, 0, 'deposit', 'chain_event', e::text, ${b.ledger + 1});
         END LOOP;
       END $$`,
    );
  await bulk(MANY);
  b.ledger += 1;
  await b.ingest([], b.ledger);
  for (let i = 0; i < 300; i++) await b.customer();

  await operations();
  for (const [name, n] of reads) {
    const before = small.get(name)!;
    expect(n, `${name}: ${before} rows before, ${n} now`).toBeLessThan(before + 300);
  }
}, 120_000);
