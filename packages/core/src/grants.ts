import type { Database, Queryable } from './db.js';

/** What services connect as, if the operator has created it. */
export const APP_ROLE = 'muxledger_app';
/** What the webhook dispatcher connects as. It talks to strangers, and needs next to nothing. */
export const WEBHOOKS_ROLE = 'muxledger_webhooks';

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
];
/** Bounded, so old rows have to go. */
const PRUNE = ['unlisted_tokens', 'ignored_events'];

const GRANTS: Record<string, string[]> = {
  [APP_ROLE]: [
    'SELECT ON ALL TABLES IN SCHEMA public',
    'USAGE ON ALL SEQUENCES IN SCHEMA public',
    ...[...ADD, ...CHANGE, 'ignored_events'].map((t) => `INSERT ON ${t}`),
    ...CHANGE.map((t) => `UPDATE ON ${t}`),
    // To lock them. No column of theirs can be changed, except by triggers.
    'UPDATE (id) ON ledger_accounts',
    ...PRUNE.map((t) => `DELETE ON ${t}`),
    'EXECUTE ON FUNCTION last_settled_entry()',
  ],
  [WEBHOOKS_ROLE]: [
    'SELECT ON schema_migrations, deployment, outbox',
    'SELECT (id, webhook_url, webhook_secret, webhook_secret_prev, webhook_secret_prev_until) ON tenants',
    'UPDATE ON outbox',
  ],
};

/**
 * Grants the roles that exist exactly what they need. They cannot change tables, nor switch
 * triggers off, nor change or remove an entry, whatever runs in a service.
 *
 * @returns the roles
 */
export async function applyGrants(db: Database): Promise<string[]> {
  const granted: string[] = [];
  const { rows } = await db.query<{ ready: boolean }>(
    `SELECT to_regprocedure('last_settled_entry()') IS NOT NULL AS ready`,
  );
  if (!rows[0]!.ready) return granted; // a schema from before there were roles
  for (const [role, grants] of Object.entries(GRANTS)) {
    if (!(await exists(db, role))) continue;
    await db.tx(async (tx) => {
      await tx.query('REVOKE ALL ON FUNCTION last_settled_entry() FROM PUBLIC');
      await tx.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
      await tx.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
      await tx.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      for (const grant of grants) await tx.query(`GRANT ${grant} TO ${role}`);
    });
    granted.push(role);
  }
  return granted;
}

async function exists(db: Queryable, role: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  return rowCount === 1;
}
