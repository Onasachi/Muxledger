import type { Database, Queryable } from './db.js';

/**
 * The roles that services connect as, where the operator has created them.
 *
 * `muxledger_app` has what all services need together, for the command line and for running
 * everything in one process. The others have what one service needs: whoever takes over the
 * one that reads the chain cannot write the proof that payouts wait for, and whoever takes
 * over the API can neither make API keys nor change where webhooks go.
 */
export const ROLES = {
  app: 'muxledger_app',
  api: 'muxledger_api',
  ingestor: 'muxledger_ingestor',
  withdrawals: 'muxledger_withdrawals',
  reconciler: 'muxledger_reconciler',
  webhooks: 'muxledger_webhooks',
} as const;

type Role = keyof typeof ROLES;

/** Rows are added, and stay. */
const ADD = [
  'ledger_entries',
  'ledger_accounts',
  'transfers',
  'reconciliations',
  'idempotency_keys',
  'audit_log',
];
const CHANGE = [
  'tenants',
  'api_keys',
  'customers',
  'assets',
  'deposit_id_counters',
  'ingest_cursor',
  'chain_events',
  'unlisted_tokens',
  'withdrawals',
  'withdrawal_attempts',
  'outbox',
  'books_proofs',
  'event_audits',
];
/** Bounded, so old rows have to go. */
const PRUNE = ['unlisted_tokens', 'ignored_events'];

/** To find out whether the schema is the right one, on the right network. */
const START = 'SELECT ON schema_migrations, deployment';
const TENANT =
  'id, name, account_c, operator_key_ref, webhook_url, pause_on_alert, withdrawals_paused_at, ' +
  'withdrawals_paused_reason, created_at';
/** Rows can be locked with that, and no more. Who they belong to cannot change. */
const lock = (...tables: string[]) => tables.map((t) => `UPDATE (id) ON ${t}`);
const insert = (...tables: string[]) => tables.map((t) => `INSERT ON ${t}`);
/** Everybody can trip the breaker, and report it. Not reset it. */
const ALARM = [
  `SELECT (${TENANT}) ON tenants`,
  'EXECUTE ON FUNCTION pause_withdrawals(uuid, text, text)',
  ...insert('outbox'),
  'SELECT (event_id) ON outbox',
];
/** What became of a webhook. Not what it says. */
const DELIVERY =
  'UPDATE (attempts, next_try_at, first_try_at, lease_until, delivered_at, failed_at, ' +
  'last_status, last_error) ON outbox';
/** What the gauges on /metrics are read from. */
const GAUGES = ['SELECT ON withdrawals, chain_events, outbox, ingest_cursor'];
const ALL_SEQUENCES = 'USAGE ON ALL SEQUENCES IN SCHEMA public';

const GRANTS: Record<Role, string[]> = {
  app: [
    'SELECT ON ALL TABLES IN SCHEMA public',
    ALL_SEQUENCES,
    ...insert(...ADD, ...CHANGE, 'ignored_events'),
    ...CHANGE.map((t) => `UPDATE ON ${t}`),
    ...lock('ledger_accounts'),
    ...PRUNE.map((t) => `DELETE ON ${t}`),
    'EXECUTE ON FUNCTION last_settled_entry()',
    'EXECUTE ON FUNCTION pause_withdrawals(uuid, text, text)',
    'EXECUTE ON FUNCTION notice_lineage(bigint)',
    'EXECUTE ON FUNCTION owed(uuid), short_of(bigint)',
  ],
  api: [
    START,
    ...ALARM,
    'UPDATE (withdrawals_paused_at, withdrawals_paused_reason) ON tenants',
    'SELECT (nonce_key) ON tenants',
    'SELECT ON api_keys, customers, deposit_id_counters, assets, ledger_accounts, ledger_entries, ' +
      'ingest_cursor, chain_events, unlisted_tokens, ignored_events, transfers, withdrawals, ' +
      'withdrawal_attempts, outbox, idempotency_keys, reconciliations, books_proofs, audit_log',
    ALL_SEQUENCES,
    ...insert(
      ...['customers', 'ledger_accounts', 'ledger_entries', 'transfers', 'withdrawals'],
      ...['idempotency_keys', 'audit_log'],
    ),
    'UPDATE (last_used_at) ON api_keys',
    'UPDATE (status) ON customers',
    'UPDATE (next) ON deposit_id_counters',
    'UPDATE (status, customer_id, resolved_at) ON chain_events',
    DELIVERY,
    ...lock('ledger_accounts'),
    'EXECUTE ON FUNCTION owed(uuid), short_of(bigint)',
  ],
  ingestor: [
    START,
    ...ALARM,
    ...GAUGES,
    'SELECT ON assets, customers, ledger_accounts, withdrawal_attempts, unlisted_tokens, ' +
      'ignored_events',
    ALL_SEQUENCES,
    ...insert(
      ...['chain_events', 'ledger_accounts', 'ledger_entries', 'withdrawal_attempts'],
      ...PRUNE,
    ),
    'UPDATE ON ingest_cursor, unlisted_tokens',
    'UPDATE (status, tx_hash, settled_ledger, lease_until, updated_at) ON withdrawals',
    'UPDATE (state, tx_hash, closed_at) ON withdrawal_attempts',
    ...lock('ledger_accounts'),
    'DELETE ON ignored_events',
    'EXECUTE ON FUNCTION owed(uuid), short_of(bigint)',
  ],
  withdrawals: [
    START,
    ...ALARM,
    ...GAUGES,
    'EXECUTE ON FUNCTION notice_lineage(bigint), owed(uuid)',
    'SELECT ON assets, customers, withdrawal_attempts, books_proofs, event_audits',
    ALL_SEQUENCES,
    ...insert('withdrawal_attempts'),
    'UPDATE (status, error_code, error, lease_until, next_attempt_at, updated_at) ON withdrawals',
    'UPDATE ON withdrawal_attempts',
    ...lock('tenants', 'assets', 'customers'),
  ],
  reconciler: [
    START,
    ...ALARM,
    ...GAUGES,
    'SELECT ON assets, ledger_accounts, ledger_entries, reconciliations, books_proofs, ' +
      'event_audits',
    ALL_SEQUENCES,
    ...insert('reconciliations', 'books_proofs'),
    'UPDATE ON books_proofs',
    'UPDATE (ledger_seq, compared_at) ON event_audits',
    'EXECUTE ON FUNCTION last_settled_entry()',
  ],
  // Talks to strangers, and needs next to nothing.
  webhooks: [
    START,
    'SELECT ON outbox',
    'SELECT (id, webhook_url, webhook_secret, webhook_secret_prev, webhook_secret_prev_until) ON tenants',
    DELIVERY,
  ],
};

/**
 * Grants the roles that exist exactly what they need. None of them can change tables, nor
 * switch triggers off, nor change or remove an entry, whatever runs in a service.
 *
 * @returns the roles
 */
export async function applyGrants(db: Database): Promise<string[]> {
  const granted: string[] = [];
  const { rows } = await db.query<{ ready: boolean }>(
    `SELECT to_regprocedure('times_undone(uuid)') IS NOT NULL AS ready`,
  );
  if (!rows[0]!.ready) return granted; // a schema from before there were roles
  // Nobody needs temporary tables, and what nobody has cannot be put in front of anything.
  // (If this is not the owner of the database, functions look there last, so it is not
  // needed.)
  await db
    .query(`DO $$ BEGIN
              EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
            END $$`)
    .catch(() => {});
  // (Nor may anybody else create anything: before Postgres 15, everybody could.)
  await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC').catch(() => {});
  for (const [service, role] of Object.entries(ROLES) as [Role, string][]) {
    if (!(await exists(db, role))) continue;
    await db.tx(async (tx) => {
      await tx.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
      await tx.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
      await tx.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ${role}`);
      await tx.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      for (const grant of GRANTS[service]) await tx.query(`GRANT ${grant} TO ${role}`);
    });
    granted.push(role);
  }
  return granted;
}

async function exists(db: Queryable, role: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  return rowCount === 1;
}
