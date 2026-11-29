import { sha256 } from './crypto.js';
import type { Database, Tx } from './db.js';
import { LedgerError } from './errors.js';

export interface IdempotentResponse {
  status: number;
  body: unknown;
}

/**
 * Runs a mutation at most once per key.
 *
 * The response is stored in the same transaction as the mutation, so there is no state
 * in which one happened without the other. A repeat of the same request gets the
 * stored response; a different request under a used key is refused. A mutation that
 * was refused leaves no trace, so it can be retried under the same key.
 */
export async function idempotent(
  db: Database,
  params: {
    tenantId: string;
    key: string;
    /** The endpoint. A key means something only together with it. */
    route: string;
    method: string;
    path: string;
    body: unknown;
  },
  fn: (tx: Tx) => Promise<IdempotentResponse>,
): Promise<IdempotentResponse & { replayed: boolean }> {
  const hash = sha256(JSON.stringify([params.method, params.path, canonical(params.body ?? null)]));
  return db.tx(async (tx) => {
    // Concurrent requests with one key queue up here and then see the stored response.
    // (In a lock space of their own: nobody can choose a key that collides with the locks
    // that services hold.)
    await tx.query('SELECT pg_advisory_xact_lock(1, hashtext($1))', [
      `${params.tenantId}:${params.route}:${params.key}`,
    ]);
    const { rows } = await tx.query<{
      request_hash: Buffer;
      response_status: number;
      response_body: unknown;
    }>(
      `SELECT request_hash, response_status, response_body
         FROM idempotency_keys WHERE tenant_id = $1 AND key = $2 AND route IN ($3, '')
        ORDER BY route DESC LIMIT 1`,
      [params.tenantId, params.key, params.route],
    );
    const stored = rows[0];
    if (stored) {
      if (!stored.request_hash.equals(hash)) {
        throw new LedgerError(
          'idempotency_key_reused',
          'this Idempotency-Key was used for a different request',
        );
      }
      return { status: stored.response_status, body: stored.response_body, replayed: true };
    }

    const response = await fn(tx);
    await tx.query(
      `INSERT INTO idempotency_keys
         (tenant_id, key, route, request_hash, response_status, response_body)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        params.tenantId,
        params.key,
        params.route,
        hash,
        response.status,
        JSON.stringify(response.body),
      ],
    );
    return { ...response, replayed: false };
  });
}

/** Key order must not make two equal requests look different. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}
