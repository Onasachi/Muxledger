import { randomBytes } from 'node:crypto';
import { type Actor, audit } from './audit.js';
import { sha256 } from './crypto.js';
import type { Queryable } from './db.js';
import { LedgerError } from './errors.js';
import { uuid } from './ids.js';
import { getTenant, hasPool } from './tenants.js';

export const SCOPES = ['read', 'write', 'withdraw'] as const;
export type Scope = (typeof SCOPES)[number];

export interface ApiKey {
  id: string;
  tenantId: string;
  name: string;
  scopes: Scope[];
}

/**
 * Issues a key. Only its hash is stored. A plain SHA-256 is enough because the key has
 * 256 bits of entropy: there is nothing to brute-force.
 *
 * @returns the key, which is not shown again
 */
export async function createApiKey(
  db: Queryable,
  params: {
    tenantId: string;
    name: string;
    scopes: Scope[];
    expiresAt?: Date | null;
    actor?: Actor;
  },
): Promise<{ id: string; key: string }> {
  if (params.expiresAt && !(params.expiresAt < new Date('9998-12-31'))) {
    throw new LedgerError('invalid_request', 'no key is valid for that long');
  }
  // Payouts are out of a pooled account. Without one, there is nothing to pay out of: customers
  // approve every payment out of their own accounts themselves.
  if (params.scopes.includes('withdraw') && !hasPool(await getTenant(db, params.tenantId))) {
    throw new LedgerError(
      'invalid_request',
      'withdraw is for paying out of a pooled account, and this business has none: its customers approve their own payments',
    );
  }
  const key = `mxl_${randomBytes(32).toString('base64url')}`;
  const id = uuid();
  await db.query(
    `INSERT INTO api_keys (id, tenant_id, name, prefix, hash, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      params.tenantId,
      params.name,
      key.slice(0, 10),
      sha256(key),
      params.scopes,
      params.expiresAt ?? null,
    ],
  );
  await audit(db, params.tenantId, {
    actor: params.actor ?? 'system',
    action: 'api_key.created',
    target: id,
    detail: { name: params.name, scopes: params.scopes, expires_at: params.expiresAt ?? null },
  });
  return { id, key };
}

export async function authenticate(db: Queryable, key: string): Promise<ApiKey | null> {
  if (!key.startsWith('mxl_')) return null;
  const { rows } = await db.query<{
    id: string;
    tenant_id: string;
    name: string;
    scopes: Scope[];
    stale: boolean;
  }>(
    `SELECT id, tenant_id, name, scopes,
            (last_used_at IS NULL OR last_used_at < now() - interval '1 minute') AS stale
       FROM api_keys
      WHERE hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
    [sha256(key)],
  );
  const row = rows[0];
  if (!row) return null;
  // At most one write per key and minute.
  if (row.stale) await db.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [row.id]);
  return { id: row.id, tenantId: row.tenant_id, name: row.name, scopes: row.scopes };
}

export async function listApiKeys(db: Queryable, tenantId: string) {
  const { rows } = await db.query<{
    id: string;
    name: string;
    prefix: string;
    scopes: Scope[];
    created_at: Date;
    last_used_at: Date | null;
    expires_at: Date | null;
    revoked_at: Date | null;
  }>(
    `SELECT id, name, prefix, scopes, created_at, last_used_at, expires_at, revoked_at
       FROM api_keys WHERE tenant_id = $1 ORDER BY created_at`,
    [tenantId],
  );
  return rows;
}

export async function revokeApiKey(
  db: Queryable,
  tenantId: string,
  id: string,
  actor: Actor = 'system',
): Promise<boolean> {
  const { rowCount } = await db.query(
    'UPDATE api_keys SET revoked_at = now() WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL',
    [tenantId, id],
  );
  if (!rowCount) return false;
  await audit(db, tenantId, { actor, action: 'api_key.revoked', target: id });
  return true;
}
