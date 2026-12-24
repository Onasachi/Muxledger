import type { Queryable, Tx } from './db.js';
import { cut } from './text.js';

export type WebhookEventType =
  | 'deposit.credited'
  | 'deposit.suspense'
  | 'withdrawal.confirmed'
  | 'withdrawal.failed'
  | 'reconciliation.mismatch'
  | 'outflow.unexpected'
  | 'event.voided'
  // Of accounts that customers hold themselves.
  | 'account.ready'
  | 'payment.confirmed'
  | 'payment.failed'
  | 'payment.declined'
  | 'device.added'
  | 'deposit.received'
  | 'fees.low'
  | 'allowance.active'
  | 'allowance.ended'
  | 'allowance.declined'
  | 'allowance.failed';

export interface WebhookEvent {
  id: string;
  type: string;
  created_at: string;
  data: Record<string, unknown>;
}

/**
 * Queues a webhook in the same transaction as the change it reports, so one cannot
 * happen without the other.
 *
 * @param subject what it reports, if that can only be reported once: a chain event, or a
 * withdrawal that has ended
 */
export async function enqueue(
  tx: Tx,
  tenantId: string,
  type: WebhookEventType,
  data: Record<string, unknown>,
  subject?: string,
): Promise<string> {
  const values = [tenantId, type, subject ?? null, JSON.stringify(data)];
  const queue = async (about: string) => {
    // The database gives it its name, so that nobody can take that for something else.
    const { rows } = await tx.query<{ event_id: string }>(
      `WITH queued AS (
         INSERT INTO outbox (tenant_id, event_type, subject, payload) VALUES ($1, $2, ${about}, $4)
         ON CONFLICT (event_id) DO NOTHING RETURNING event_id
       )
       SELECT event_id, pg_notify('muxledger_outbox', '') FROM queued`,
      values,
    );
    return rows[0]?.event_id;
  };
  // Somebody may have said something else about that, also by the name that it would have then. What
  // is true is said all the same.
  const other = `$3::text || ' ' || encode(sha256(convert_to($4::jsonb::text, 'UTF8')), 'hex')`;
  for (const about of ['$3::text', other]) {
    const queued = await queue(about);
    if (queued) return queued;
    const { rows: same } = await tx.query<{ event_id: string }>(
      `SELECT event_id FROM outbox
        WHERE event_id = event_name($1, $2, ${about}) AND payload = $4::jsonb
          AND $3::text IS NOT NULL`,
      values,
    );
    if (same[0]) return same[0].event_id;
  }
  // (That name nobody has thought of.)
  return (await queue(`$3::text || ' ' || gen_random_uuid()`))!;
}

export interface OutboxItem {
  /** Row ID, used as the pagination cursor. */
  id: string;
  tenantId: string;
  event: WebhookEvent;
  attempts: number;
  firstTryAt: Date | null;
}

interface OutboxRow {
  id: string;
  event_id: string;
  tenant_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: Date;
  attempts: number;
  first_try_at: Date | null;
}

const toItem = (r: OutboxRow): OutboxItem => ({
  id: r.id,
  tenantId: r.tenant_id,
  attempts: r.attempts,
  firstTryAt: r.first_try_at,
  event: {
    id: r.event_id,
    type: r.event_type,
    created_at: r.created_at.toISOString(),
    data: r.payload,
  },
});

/**
 * Leases events that are due, at most `perTenant` of them at a time for one tenant, and in
 * turns: neither an endpoint that hangs nor one with a long queue may use up the capacity
 * that others need.
 *
 * A dispatcher that dies mid-delivery loses its lease and another one picks the event up,
 * which is why delivery is at-least-once.
 */
export async function leaseOutbox(
  db: Queryable,
  params: { limit: number; leaseSeconds: number; perTenant?: number },
): Promise<OutboxItem[]> {
  const { rows } = await db.query<OutboxRow>(
    `UPDATE outbox o
        SET lease_until = now() + make_interval(secs => $2),
            attempts = LEAST(attempts, 1000) + 1,
            first_try_at = COALESCE(first_try_at, now())
       FROM (
         SELECT id FROM (
           SELECT due.id, due.next_try_at,
                  live.n + row_number() OVER (PARTITION BY t.id
                                              ORDER BY due.next_try_at, due.id) AS turn
             FROM tenants t
            CROSS JOIN LATERAL (
              SELECT count(*) AS n FROM outbox l
               WHERE l.tenant_id = t.id AND l.lease_until >= now()
                 AND l.delivered_at IS NULL AND l.failed_at IS NULL
            ) live
            CROSS JOIN LATERAL (
              SELECT x.id, x.next_try_at FROM outbox x
               WHERE x.tenant_id = t.id AND x.delivered_at IS NULL AND x.failed_at IS NULL
                 AND x.next_try_at <= now()
                 AND (x.lease_until IS NULL OR x.lease_until < now())
               ORDER BY x.next_try_at, x.id
               LIMIT GREATEST(0, $3 - live.n)
                 FOR UPDATE SKIP LOCKED
            ) due
            WHERE t.webhook_url IS NOT NULL AND t.webhook_secret IS NOT NULL
         ) q
          ORDER BY turn, next_try_at, id
          LIMIT $1
       ) picked
      WHERE o.id = picked.id
      RETURNING o.id, o.event_id, o.tenant_id, o.event_type, o.payload, o.created_at,
                o.attempts, o.first_try_at`,
    [params.limit, params.leaseSeconds, params.perTenant ?? params.limit],
  );
  return rows.map(toItem).sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
}

export async function markDelivered(db: Queryable, id: string, status: number): Promise<void> {
  await db.query(
    `UPDATE outbox SET delivered_at = now(), lease_until = NULL, last_status = $2, last_error = NULL
     WHERE id = $1`,
    [id, status],
  );
}

export async function markAttemptFailed(
  db: Queryable,
  id: string,
  result: { status: number | null; error: string; retryInSeconds: number | null },
): Promise<void> {
  await db.query(
    `UPDATE outbox SET
       lease_until = NULL, last_status = $2, last_error = $3,
       next_try_at = CASE WHEN $4::float8 IS NULL THEN next_try_at
                          ELSE now() + make_interval(secs => $4::float8) END,
       failed_at = CASE WHEN $4::float8 IS NULL THEN now() END
     WHERE id = $1`,
    [id, result.status, cut(result.error), result.retryInSeconds],
  );
}

export interface Delivery {
  cursor: string;
  id: string;
  type: string;
  createdAt: Date;
  attempts: number;
  deliveredAt: Date | null;
  failedAt: Date | null;
  nextTryAt: Date | null;
  lastStatus: number | null;
  lastError: string | null;
  data: Record<string, unknown>;
}

export async function listDeliveries(
  db: Queryable,
  tenantId: string,
  params: { limit: number; before?: string; status?: 'pending' | 'delivered' | 'failed' },
): Promise<Delivery[]> {
  const filter = {
    pending: 'AND delivered_at IS NULL AND failed_at IS NULL',
    delivered: 'AND delivered_at IS NOT NULL',
    failed: 'AND failed_at IS NOT NULL',
  };
  const { rows } = await db.query<
    OutboxRow & {
      delivered_at: Date | null;
      failed_at: Date | null;
      next_try_at: Date;
      last_status: number | null;
      last_error: string | null;
    }
  >(
    `SELECT id, event_id, tenant_id, event_type, payload, created_at, attempts, first_try_at,
            delivered_at, failed_at, next_try_at, last_status, last_error
       FROM outbox
      WHERE tenant_id = $1 AND ($2::bigint IS NULL OR id < $2)
        ${params.status ? filter[params.status] : ''}
      ORDER BY id DESC LIMIT $3`,
    [tenantId, params.before ?? null, params.limit],
  );
  return rows.map((r) => ({
    cursor: r.id,
    id: r.event_id,
    type: r.event_type,
    createdAt: r.created_at,
    attempts: r.attempts,
    deliveredAt: r.delivered_at,
    failedAt: r.failed_at,
    nextTryAt: r.delivered_at || r.failed_at ? null : r.next_try_at,
    lastStatus: r.last_status,
    lastError: r.last_error,
    data: r.payload,
  }));
}

/** Queues an event again, with a fresh retry window. Receivers dedupe on its ID. */
export async function redeliver(db: Queryable, tenantId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE outbox SET delivered_at = NULL, failed_at = NULL, first_try_at = NULL, attempts = 0,
                       next_try_at = now(), lease_until = NULL
     WHERE tenant_id = $1 AND event_id = $2`,
    [tenantId, id],
  );
  if (rowCount) await db.query(`SELECT pg_notify('muxledger_outbox', '')`);
  return rowCount === 1;
}
