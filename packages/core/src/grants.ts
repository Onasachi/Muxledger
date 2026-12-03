import type { Database, Queryable } from './db.js';

/**
 * The roles that services connect as, where the operator has created them.
 *
 * `muxledger_app` has what all services need together, for the command line and for running
 * everything in one process. The others have what one service needs: whoever takes over the
 * one that reads the chain cannot write the proof that payouts wait for, and whoever takes
 * over the API can neither make API keys nor change where webhooks go. `muxledger_onboarding`
 * makes businesses for developers who sign in to the dashboard: it can make keys and set
 * webhooks, but only for businesses that it made, and nothing that moves money. `muxledger_sign`
 * does what customers did on the signing page: it cannot ask anything of them, only see through
 * what they signed.
 */
export const ROLES = {
  app: 'muxledger_app',
  api: 'muxledger_api',
  ingestor: 'muxledger_ingestor',
  withdrawals: 'muxledger_withdrawals',
  reconciler: 'muxledger_reconciler',
  webhooks: 'muxledger_webhooks',
  onboarding: 'muxledger_onboarding',
  sign: 'muxledger_sign',
} as const;

type Role = keyof typeof ROLES;

/**
 * What services say about something new. The rest is for the database to say: when that was, what
 * its number is, what came before, and what has become of it.
 */
const COLUMNS = {
  audit_log: 'tenant_id, actor, action, target, detail',
  books_proofs: 'tenant_id, asset_id, ledger_seq, balance, refuted_ledger',
  chain_events:
    'tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index, ' +
    'token_c, asset_id, from_addr, to_addr, amount, to_muxed_id, closed_at, status, detail, ' +
    'customer_id, withdrawal_id, spent_nonces',
  customers: 'id, tenant_id, external_ref, muxed_id',
  idempotency_keys: 'tenant_id, key, route, request_hash, response_status, response_body',
  ignored_events:
    'tenant_id, event_id, token_c, asset, ledger_seq, tx_hash, from_addr, amount, to_muxed_id, ' +
    'closed_at',
  ledger_accounts: 'id, tenant_id, asset_id, kind, customer_id',
  ledger_entries:
    'tenant_id, txn_id, account_id, amount, balance_after, reason, ref_type, ref_id, ' +
    'ledger_seq, note',
  // (Its name follows from what it is about; those of earlier versions are passed over.)
  outbox: 'tenant_id, event_id, event_type, subject, payload',
  reconciliations: 'tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status, detail',
  transfers: 'id, tenant_id, asset_id, from_customer_id, to_customer_id, amount, memo',
  unlisted_tokens:
    'tenant_id, token_c, asset, events, first_ledger, last_ledger, last_event_id, last_tx_hash, ' +
    'last_from, last_amount, last_muxed_id',
  withdrawal_attempts:
    'id, tenant_id, withdrawal_id, nonce, signed_ledger, expiration_ledger, func_xdr, auth_xdr, ' +
    'state, outcome, tx_hash, closed_at',
  withdrawals:
    'id, tenant_id, customer_id, asset_id, account_id, destination, destination_base, amount, ' +
    'fee, idem_key, status',
} as const;

/** Rows are added, and stay. */
const ADD = [
  'account_deposits',
  'fee_accounts',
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
  'customer_accounts',
  'passkeys',
  'signing_requests',
  'account_watch',
  'network_fees',
];
/** Bounded, so old rows have to go. */
const PRUNE = ['unlisted_tokens', 'ignored_events'] as const;

/** To find out whether the schema is the right one, on the right network. */
const START = 'SELECT ON schema_migrations, deployment';
const TENANT =
  'id, name, account_c, operator_key_ref, webhook_url, pause_on_alert, withdrawals_paused_at, ' +
  'withdrawals_paused_reason, created_at';
/** Rows can be locked with that, and no more. Who they belong to cannot change. */
const lock = (...tables: string[]) => tables.map((t) => `UPDATE (id) ON ${t}`);
const insert = (...tables: (keyof typeof COLUMNS)[]) =>
  tables.map((t) => `INSERT (${COLUMNS[t]}) ON ${t}`);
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
    ...[...ADD, ...CHANGE, 'ignored_events'].map((t) => `INSERT ON ${t}`),
    ...CHANGE.map((t) => `UPDATE ON ${t}`),
    ...lock('ledger_accounts'),
    ...PRUNE.map((t) => `DELETE ON ${t}`),
    'EXECUTE ON FUNCTION last_settled_entry()',
    'EXECUTE ON FUNCTION pause_withdrawals(uuid, text, text)',
    'EXECUTE ON FUNCTION notice_lineage(bigint), notice_reading(bigint), nothing_to_notice()',
    'EXECUTE ON FUNCTION reading_is_known(uuid), held_back(uuid), payouts_held_back(uuid)',
    'EXECUTE ON FUNCTION owed(uuid), short_of(bigint), spent_of(bigint)',
    'EXECUTE ON FUNCTION free_nonce(uuid, text), deposit_address(text, numeric)',
    // Invitations are made at the command line; the rest of onboarding can run in this process.
    'INSERT ON invitations, developers, sign_in_challenges, memberships, operator_keys',
    'UPDATE (uses_left) ON invitations',
    'UPDATE (last_seen_at) ON developers',
    'UPDATE (used_at) ON sign_in_challenges',
    'EXECUTE ON FUNCTION hosted_set_webhook(uuid, uuid, boolean, text, bytea, integer)',
    'EXECUTE ON FUNCTION hosted_revoke_api_key(uuid, uuid, uuid)',
    // Requests for an invitation: decided here too, and deleted for whoever wants theirs gone.
    'INSERT, DELETE ON access_requests',
    'UPDATE (decision, decided_at, decided_by, invitation_id) ON access_requests',
  ],
  api: [
    START,
    ...ALARM,
    'UPDATE (withdrawals_paused_at, withdrawals_paused_reason) ON tenants',
    'SELECT ON api_keys, customers, deposit_id_counters, assets, ledger_accounts, ledger_entries, ' +
      'ingest_cursor, chain_events, unlisted_tokens, ignored_events, transfers, withdrawals, ' +
      'withdrawal_attempts, outbox, idempotency_keys, reconciliations, books_proofs, audit_log',
    ALL_SEQUENCES,
    ...insert('customers', 'ledger_accounts', 'ledger_entries', 'transfers', 'withdrawals'),
    ...insert('idempotency_keys', 'audit_log'),
    'UPDATE (last_used_at) ON api_keys',
    'UPDATE (status) ON customers',
    'UPDATE (next) ON deposit_id_counters',
    'UPDATE (status, customer_id, resolved_at) ON chain_events',
    DELIVERY,
    ...lock('ledger_accounts'),
    'EXECUTE ON FUNCTION owed(uuid), short_of(bigint), spent_of(bigint)',
    'EXECUTE ON FUNCTION free_nonce(uuid, text), deposit_address(text, numeric)',
    // Asks customers for their account, for payments and for backup devices; calls off what still
    // waits. What they do is for the signing service to see through.
    'SELECT ON customer_accounts, passkeys, signing_requests, account_deposits',
    'SELECT (tenant_id, public_key, created_at) ON fee_accounts',
    // Whether the business pays its customers' network fees, or they do: the business's choice.
    'SELECT, INSERT (tenant_id, paid_by), UPDATE (paid_by) ON network_fees',
    'INSERT (tenant_id, external_ref) ON customer_accounts',
    'INSERT (tenant_id, customer_account_id, kind, token_hash, asset_id, amount, destination, ' +
      'return_url, expires_at) ON signing_requests',
    'UPDATE (status) ON signing_requests',
  ],
  ingestor: [
    START,
    ...ALARM,
    ...GAUGES,
    'SELECT ON assets, customers, ledger_accounts, withdrawal_attempts, unlisted_tokens, ' +
      'ignored_events',
    ALL_SEQUENCES,
    ...insert('chain_events', 'ledger_accounts', 'ledger_entries', 'withdrawal_attempts'),
    ...insert(...PRUNE),
    'UPDATE (cursor, ledger_seq, latest_ledger, latest_closed_at, polled_at, advanced_at, ' +
      'behind_ledger, slack, error) ON ingest_cursor',
    'UPDATE (events, last_ledger, last_event_id, last_tx_hash, last_from, last_amount, ' +
      'last_muxed_id, seen_at) ON unlisted_tokens',
    'UPDATE (status, tx_hash, settled_ledger, lease_until, updated_at) ON withdrawals',
    'UPDATE (state, tx_hash, closed_at) ON withdrawal_attempts',
    ...lock('ledger_accounts'),
    'DELETE ON ignored_events',
    'EXECUTE ON FUNCTION owed(uuid), short_of(bigint), spent_of(bigint)',
    // What arrives in the accounts that customers hold, as the chain says, and how far it read.
    'SELECT ON customer_accounts, account_deposits, account_watch',
    'INSERT (tenant_id, customer_account_id, asset_id, event_id, amount, from_addr, ' +
      'to_muxed_id, tx_hash, ledger_seq, closed_at) ON account_deposits',
    'UPDATE (cursor, ledger_seq) ON account_watch',
  ],
  withdrawals: [
    START,
    ...ALARM,
    ...GAUGES,
    'EXECUTE ON FUNCTION notice_lineage(bigint), notice_reading(bigint), nothing_to_notice()',
    'EXECUTE ON FUNCTION reading_is_known(uuid), held_back(uuid), owed(uuid), spent_elsewhere(uuid)',
    'SELECT ON assets, customers, withdrawal_attempts, books_proofs, event_audits',
    // The payout keys of businesses made for developers, sealed.
    'SELECT ON operator_keys',
    ALL_SEQUENCES,
    ...insert('withdrawal_attempts'),
    'UPDATE (status, error_code, error, lease_until, next_attempt_at, updated_at) ON withdrawals',
    'UPDATE (state, closed_at, unspent_ledger, submissions, handed_over, submitted_at, tx_hash, ' +
      'reference, outcome, error) ON withdrawal_attempts',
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
    'UPDATE (ledger_seq, balance, proven_at, refuted_ledger) ON books_proofs',
    'UPDATE (ledger_seq, compared_at) ON event_audits',
    'EXECUTE ON FUNCTION last_settled_entry(), notice_lineage(bigint), notice_reading(bigint), ' +
      'nothing_to_notice()',
  ],
  // Makes a business with its pooled account, keys and webhook, for a developer who signed in with
  // a wallet. What it may change, the database lets it change for businesses that it made only;
  // it cannot read a webhook secret, nor a payout key, nor anything that says what moves money.
  onboarding: [
    START,
    `SELECT (${TENANT}) ON tenants`,
    'INSERT (id, name, account_c, operator_key_ref, nonce_key) ON tenants',
    'SELECT ON assets, ledger_accounts, memberships, developers, invitations, sign_in_challenges',
    'SELECT (id, tenant_id, name, prefix, scopes, created_at, last_used_at, expires_at, ' +
      'revoked_at) ON api_keys',
    'SELECT (id, public_key, created_at) ON operator_keys',
    'SELECT (tenant_id, stream, cursor, ledger_seq) ON ingest_cursor',
    'SELECT (tenant_id, token_c) ON unlisted_tokens',
    ALL_SEQUENCES,
    'INSERT ON developers, sign_in_challenges, memberships, operator_keys',
    // Requests from the public form, and the invitations its admins make for them (for one
    // developer each, for a month at most: the database says so).
    'SELECT ON access_requests',
    'INSERT (id, name, email, project, address) ON access_requests',
    'UPDATE (decision, decided_at, decided_by, invitation_id) ON access_requests',
    'INSERT (id, code_hash, note, uses_left, expires_at) ON invitations',
    'INSERT (tenant_id) ON deposit_id_counters',
    'INSERT (tenant_id, stream, cursor, ledger_seq, latest_ledger, advanced_at, ' +
      'unnoticed_by_signer, unnoticed_by_comparer) ON ingest_cursor',
    'INSERT (id, tenant_id, contract_c, code, issuer, decimals, opening_ledger) ON assets',
    'INSERT (id, tenant_id, name, prefix, hash, scopes, expires_at) ON api_keys',
    ...insert('ledger_accounts', 'audit_log'),
    'UPDATE (cursor, ledger_seq) ON ingest_cursor',
    'UPDATE (uses_left) ON invitations',
    'UPDATE (last_seen_at) ON developers',
    'UPDATE (used_at) ON sign_in_challenges',
    'DELETE ON unlisted_tokens, sign_in_challenges',
    'EXECUTE ON FUNCTION hosted_set_webhook(uuid, uuid, boolean, text, bytea, integer)',
    'EXECUTE ON FUNCTION hosted_revoke_api_key(uuid, uuid, uuid)',
  ],
  // Sees through what customers do on the signing page: sets up the account that they made, adds
  // the devices that they approved, sends the payments that they signed, and reports it. It cannot
  // ask them for anything (but a backup device, on the page where they just made their account),
  // nor read a secret, nor anything of the books.
  sign: [
    START,
    'SELECT (id, name) ON tenants',
    'SELECT ON assets, customer_accounts, passkeys, signing_requests',
    ALL_SEQUENCES,
    'UPDATE (kind, address) ON customer_accounts',
    'INSERT (tenant_id, customer_account_id, credential_id, public_key, key_data) ON passkeys',
    'UPDATE (signer_since) ON passkeys',
    'INSERT (tenant_id, customer_account_id, kind, token_hash, expires_at) ON signing_requests',
    'UPDATE (status, passkey_id, challenge, entry, expiration_ledger, tx_hash, error, ' +
      'network_fee) ON signing_requests',
    'SELECT ON network_fees',
    ...insert('outbox'),
    'SELECT (event_id) ON outbox',
    // The fee accounts of businesses: made here, sealed, and opened to pay their customers' fees.
    'SELECT, INSERT (tenant_id, public_key, sealed) ON fee_accounts',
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
 * Every role can change what it is set to when it connects, and that outlives whoever did it. So
 * that is taken back as well.
 *
 * @returns the roles
 */
export async function applyGrants(db: Database): Promise<string[]> {
  const granted: string[] = [];
  const { rows } = await db.query<{ ready: boolean }>(
    `SELECT to_regprocedure('held_back(uuid)') IS NOT NULL AS ready`,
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
  for (const { role } of await roleSettings(db)) {
    // (That takes a right which the owner of the database need not have: see doctor.)
    await db.query(`ALTER ROLE ${role} RESET ALL`).catch(() => {});
    await db
      .query(
        `DO $$ BEGIN
           EXECUTE format('ALTER ROLE ${role} IN DATABASE %I RESET ALL', current_database());
         END $$`,
      )
      .catch(() => {});
  }
  return granted;
}

/** What the roles of services are set to when they connect. It should be nothing. */
export async function roleSettings(db: Queryable): Promise<{ role: string; settings: string[] }[]> {
  const { rows } = await db.query<{ role: string; settings: string[] }>(
    `SELECT r.rolname AS role, array_agg(x.setting ORDER BY x.setting) AS settings
       FROM pg_db_role_setting s
       JOIN pg_roles r ON r.oid = s.setrole
       LEFT JOIN pg_database d ON d.oid = s.setdatabase
      CROSS JOIN LATERAL unnest(s.setconfig) AS x(setting)
      WHERE r.rolname = ANY($1) AND (s.setdatabase = 0 OR d.datname = current_database())
      GROUP BY r.rolname ORDER BY r.rolname`,
    [Object.values(ROLES)],
  );
  return rows;
}

async function exists(db: Queryable, role: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  return rowCount === 1;
}
