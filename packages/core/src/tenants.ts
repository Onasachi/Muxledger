import { randomBytes } from 'node:crypto';
import { endOfLedgerCursor, isContract } from '@muxledger/stellar';
import type { Actor } from './audit.js';
import { audit } from './audit.js';
import type { SecretBox } from './crypto.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { enqueue } from './outbox.js';

export interface Tenant {
  id: string;
  name: string;
  /**
   * Pooled smart account: of a business made before it was retired. Null for one whose customers
   * hold their own accounts, which is every business made since.
   */
  account: string | null;
  operatorKeyRef: string | null;
  webhookUrl: string | null;
  pauseOnAlert: boolean;
  withdrawalsPausedAt: Date | null;
  withdrawalsPausedReason: string | null;
  createdAt: Date;
}

const COLUMNS = `id, name, account_c, operator_key_ref, webhook_url, pause_on_alert,
  withdrawals_paused_at, withdrawals_paused_reason, created_at`;

interface TenantRow {
  id: string;
  name: string;
  account_c: string | null;
  operator_key_ref: string | null;
  webhook_url: string | null;
  pause_on_alert: boolean;
  withdrawals_paused_at: Date | null;
  withdrawals_paused_reason: string | null;
  created_at: Date;
}

const fromRow = (r: TenantRow): Tenant => ({
  id: r.id,
  name: r.name,
  account: r.account_c,
  operatorKeyRef: r.operator_key_ref,
  webhookUrl: r.webhook_url,
  pauseOnAlert: r.pause_on_alert,
  withdrawalsPausedAt: r.withdrawals_paused_at,
  withdrawalsPausedReason: r.withdrawals_paused_reason,
  createdAt: r.created_at,
});

/** What the nonces of payouts are made with. Public, they would tell what payouts are called. */
const NONCE_KEY_BYTES = 32;

export async function createTenant(
  tx: Tx,
  params: {
    name: string;
    /** A pooled account, as businesses had before it was retired; none, for one made now. */
    account?: string | null;
    operatorKeyRef?: string;
    startLedger: number;
    /** Those it had, if this database has lost it. */
    id?: string;
    nonceKey?: Buffer;
    actor?: Actor;
  },
): Promise<Tenant> {
  const account = params.account ?? null;
  if (account !== null && !isContract(account)) {
    throw new LedgerError('invalid_request', 'account must be a C... contract address');
  }
  if (account === null && params.operatorKeyRef) {
    throw new LedgerError(
      'invalid_request',
      'without a pooled account there is nothing to pay out',
    );
  }
  const { nonceKey = randomBytes(NONCE_KEY_BYTES) } = params;
  if (nonceKey.length !== NONCE_KEY_BYTES) {
    throw new LedgerError('invalid_request', `a nonce key has ${NONCE_KEY_BYTES} bytes`);
  }
  const id = params.id ?? uuid();
  if (!isUuid(id)) throw new LedgerError('invalid_request', 'not the ID of a business');
  const { rowCount: taken } = await tx.query('SELECT 1 FROM tenants WHERE id = $1', [id]);
  if (taken) throw new LedgerError('invalid_request', 'there is a business with this ID');
  // Without a pooled account, its columns are not named at all: onboarding may not write them.
  const { rows } =
    account === null
      ? await tx.query<TenantRow>(
          `INSERT INTO tenants (id, name, nonce_key) VALUES ($1, $2, $3) RETURNING ${COLUMNS}`,
          [id, params.name, nonceKey],
        )
      : await tx.query<TenantRow>(
          `INSERT INTO tenants (id, name, account_c, operator_key_ref, nonce_key)
           VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
          [id, params.name, account, params.operatorKeyRef ?? null, nonceKey],
        );
  await audit(tx, id, {
    actor: params.actor ?? 'system',
    action: 'tenant.created',
    detail: {
      account,
      nonce_key: params.nonceKey ? 'given' : 'new',
      ...(params.id !== undefined && { id: 'given' }),
    },
  });
  // The numbers of its customers: of accounts that they hold, or of a pooled account's customers.
  await tx.query('INSERT INTO deposit_id_counters (tenant_id) VALUES ($1)', [id]);
  // What only a pooled account needs: the reading of what moves it.
  if (account === null) return fromRow(rows[0]!);
  for (const stream of ['main', 'unlisted']) {
    // If it was there before, something may have been signed that this database does not know of.
    const anew = params.nonceKey === undefined;
    await tx.query(
      `INSERT INTO ingest_cursor
         (tenant_id, stream, cursor, ledger_seq, latest_ledger, advanced_at, unnoticed_by_signer,
          unnoticed_by_comparer)
       VALUES ($1, $2, $3, $4, $4, now(), $5, $5)`,
      [id, stream, endOfLedgerCursor(params.startLedger), params.startLedger, !anew],
    );
  }
  return fromRow(rows[0]!);
}

/** What its payouts are recognised by, also in a database that has lost it. */
export async function nonceKeyOf(
  db: Queryable,
  tenantId: string,
): Promise<{ key: Buffer; given: boolean }> {
  const { rows } = await db.query<{ nonce_key: Buffer; given: boolean }>(
    `SELECT nonce_key, EXISTS (
              SELECT 1 FROM audit_log l
               WHERE l.tenant_id = t.id AND l.action = 'tenant.created'
                 AND l.detail ->> 'nonce_key' = 'given') AS given
       FROM tenants t WHERE id = $1`,
    [tenantId],
  );
  return { key: rows[0]!.nonce_key, given: rows[0]!.given };
}

export async function getTenant(db: Queryable, id: string): Promise<Tenant> {
  const { rows } = await db.query<TenantRow>(`SELECT ${COLUMNS} FROM tenants WHERE id = $1`, [id]);
  if (!rows[0]) throw new LedgerError('not_found', 'no such tenant');
  return fromRow(rows[0]);
}

export async function listTenants(db: Queryable): Promise<Tenant[]> {
  const { rows } = await db.query<TenantRow>(`SELECT ${COLUMNS} FROM tenants ORDER BY created_at`);
  return rows.map(fromRow);
}

export async function updateTenant(
  db: Queryable,
  id: string,
  patch: { name?: string; operatorKeyRef?: string | null; pauseOnAlert?: boolean },
  actor: Actor = 'system',
): Promise<void> {
  await db.query(
    `UPDATE tenants SET
       name = COALESCE($2, name),
       operator_key_ref = CASE WHEN $3 THEN $4 ELSE operator_key_ref END,
       pause_on_alert = COALESCE($5, pause_on_alert)
     WHERE id = $1`,
    [
      id,
      patch.name ?? null,
      patch.operatorKeyRef !== undefined,
      patch.operatorKeyRef ?? null,
      patch.pauseOnAlert ?? null,
    ],
  );
  await audit(db, id, { actor, action: 'tenant.updated', detail: { ...patch } });
}

// ---------------------------------------------------------------- webhook secrets

/** What a webhook secret is sealed for: that business, and nothing else. */
export const secretContext = (tenantId: string) => `webhook-secret:${tenantId}`;

/**
 * Sets the webhook URL and issues a new signing secret. The previous secret keeps
 * signing for `overlapHours`, so receivers can switch without dropping events.
 *
 * @returns the new secret, which is not shown again
 */
export async function setWebhook(
  db: Queryable,
  box: SecretBox,
  tenantId: string,
  params: { url?: string | null; overlapHours?: number; actor?: Actor },
): Promise<string> {
  const secret = randomBytes(32);
  await db.query(
    `UPDATE tenants SET
       webhook_url = CASE WHEN $2 THEN $3 ELSE webhook_url END,
       webhook_secret_prev = webhook_secret,
       webhook_secret_prev_until = CASE WHEN webhook_secret IS NULL THEN NULL
                                        ELSE now() + make_interval(hours => $4) END,
       webhook_secret = $5
     WHERE id = $1`,
    [
      tenantId,
      params.url !== undefined,
      params.url ?? null,
      params.overlapHours ?? 24,
      box.seal(secret, secretContext(tenantId)),
    ],
  );
  await audit(db, tenantId, {
    actor: params.actor ?? 'system',
    action: params.url === undefined ? 'webhook.secret_rotated' : 'webhook.set',
    detail: { ...(params.url !== undefined && { url: params.url }) },
  });
  return `whsec_${secret.toString('base64url')}`;
}

/** Seals every webhook secret again, with the first key of the box. */
export async function resealWebhookSecrets(db: Queryable, box: SecretBox): Promise<number> {
  const { rows } = await db.query<{ id: string; current: Buffer | null; prev: Buffer | null }>(
    `SELECT id, webhook_secret AS current, webhook_secret_prev AS prev FROM tenants
      WHERE webhook_secret IS NOT NULL OR webhook_secret_prev IS NOT NULL`,
  );
  for (const { id, current, prev } of rows) {
    const context = secretContext(id);
    const again = (sealed: Buffer | null) => sealed && box.seal(box.open(sealed, context), context);
    await db.query(
      `UPDATE tenants SET webhook_secret = $2, webhook_secret_prev = $3
        WHERE id = $1 AND webhook_secret IS NOT DISTINCT FROM $4
          AND webhook_secret_prev IS NOT DISTINCT FROM $5`,
      [id, again(current), again(prev), current, prev],
    );
  }
  return rows.length;
}

/** Secrets to sign with: the current one first, then one being rotated out. */
export async function webhookSecrets(
  db: Queryable,
  box: SecretBox,
  tenantId: string,
): Promise<{ url: string | null; secrets: Buffer[] }> {
  const { rows } = await db.query<{
    webhook_url: string | null;
    webhook_secret: Buffer | null;
    prev: Buffer | null;
  }>(
    `SELECT webhook_url, webhook_secret,
            CASE WHEN webhook_secret_prev_until > now() THEN webhook_secret_prev END AS prev
       FROM tenants WHERE id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) throw new LedgerError('not_found', 'no such tenant');
  return {
    url: row.webhook_url,
    secrets: [row.webhook_secret, row.prev]
      .filter((s): s is Buffer => s !== null)
      .map((s) => box.open(s, secretContext(tenantId))),
  };
}

// ---------------------------------------------------------------- circuit breaker

/** Stops payouts. If they are stopped already, for another reason, then for this one as well. */
export async function pauseWithdrawals(
  tx: Queryable,
  tenantId: string,
  reason: string,
  actor: Actor,
): Promise<boolean> {
  // Services may call this, and not write what it writes: they could start payouts again.
  const { rows } = await tx.query<{ paused: boolean }>(
    'SELECT pause_withdrawals($1, $2, $3) AS paused',
    [tenantId, reason, actor],
  );
  return rows[0]!.paused;
}

/** Assets of which more was promised to customers than there is. */
export async function shortfalls(
  db: Queryable,
  tenantId: string,
): Promise<{ asset: string; contract: string; short: bigint }[]> {
  const { rows } = await db.query<{ code: string; contract: string; short: string }>(
    'SELECT code, contract, short FROM shortfalls($1)',
    [tenantId],
  );
  return rows.map((r) => ({ asset: r.code, contract: r.contract, short: BigInt(r.short) }));
}

/**
 * Allows payouts again. Not while the books are known to be wrong, or while more is promised
 * than there is, unless somebody insists.
 *
 * @param seen when they were stopped, as it was shown to whoever wants them to go on. What has
 * stopped them since, nobody has looked into.
 */
export async function resumeWithdrawals(
  tx: Queryable,
  tenantId: string,
  actor: Actor,
  seen: Date,
  options: { despiteMismatch?: boolean; despiteShortfall?: boolean } = {},
): Promise<boolean> {
  if (!(await getTenant(tx, tenantId)).withdrawalsPausedAt) return false;
  const { rows: wrong } = await tx.query<{ code: string }>(
    `SELECT a.code FROM assets a CROSS JOIN LATERAL (
       SELECT status FROM reconciliations r
        WHERE r.tenant_id = a.tenant_id AND r.asset_id = a.id ORDER BY r.id DESC LIMIT 1
     ) last
      WHERE a.tenant_id = $1 AND last.status = 'mismatch' ORDER BY a.code`,
    [tenantId],
  );
  const assets = wrong.map((r) => r.code);
  if (assets.length > 0 && !options.despiteMismatch) {
    throw new LedgerError(
      'books_mismatch',
      `the books of ${assets.join(', ')} do not match the chain`,
      { assets },
    );
  }
  const short = await shortfalls(tx, tenantId);
  if (short.length > 0 && !options.despiteShortfall) {
    throw new LedgerError(
      'books_short',
      `more ${short.map((s) => s.asset).join(', ')} is promised to customers than there is`,
      {
        short: short.map((s) => ({
          asset: s.asset,
          asset_contract: s.contract,
          amount: s.short.toString(),
        })),
      },
    );
  }
  const { rowCount } = await tx.query(
    `UPDATE tenants SET withdrawals_paused_at = NULL, withdrawals_paused_reason = NULL
      WHERE id = $1 AND date_trunc('milliseconds', withdrawals_paused_at) = $2`,
    [tenantId, seen],
  );
  if (!rowCount) {
    const now = await getTenant(tx, tenantId);
    throw new LedgerError('withdrawals_paused', 'payouts were stopped again meanwhile', {
      reason: now.withdrawalsPausedReason,
      since: now.withdrawalsPausedAt?.toISOString() ?? null,
    });
  }
  await audit(tx, tenantId, {
    actor,
    action: 'withdrawals.resumed',
    detail: {
      ...(assets.length > 0 && { despite_mismatch_of: assets }),
      ...(short.length > 0 && { despite_shortfall_of: short.map((s) => s.asset) }),
    },
  });
  return true;
}

/**
 * Raises an alert: notifies the business and, unless the tenant opted out, trips the
 * circuit breaker.
 */
export async function raiseAlert(
  tx: Tx,
  tenantId: string,
  alert: {
    type: 'reconciliation.mismatch' | 'outflow.unexpected';
    data: Record<string, unknown>;
    reason: string;
    subject?: string;
  },
): Promise<void> {
  const tenant = await getTenant(tx, tenantId);
  let paused = tenant.withdrawalsPausedAt !== null;
  if (tenant.pauseOnAlert) {
    await pauseWithdrawals(tx, tenantId, alert.reason, 'system');
    paused = true;
  }
  const data = { ...alert.data, withdrawals_paused: paused };
  await enqueue(tx, tenantId, alert.type, data, alert.subject);
}

/** A business that has a pooled account (made before it was retired), with it. */
export type PooledTenant = Tenant & { account: string };

export function hasPool(tenant: Tenant): tenant is PooledTenant {
  return tenant.account !== null;
}

/** For what only a pooled account does: refused for a business whose customers hold their own. */
export function pooled(tenant: Tenant): PooledTenant {
  if (!hasPool(tenant)) {
    throw new LedgerError(
      'no_pooled_account',
      'this business has no pooled account: its customers hold their own (/v1/accounts)',
    );
  }
  return tenant;
}
