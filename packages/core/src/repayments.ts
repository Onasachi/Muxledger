import type { Queryable, Tx } from './db.js';
import { post } from './ledger.js';

/**
 * Has a customer pay back what they had spent of deposits that were undone, up to a limit. It
 * goes to suspense, which has borne it.
 *
 * @param eventId of one such deposit; otherwise of all of them
 * @returns what was paid back
 */
export async function repay(
  tx: Tx,
  params: {
    tenantId: string;
    assetId: string;
    customerId: string;
    account: string;
    suspense: string;
    most: bigint;
    eventId?: string;
  },
): Promise<bigint> {
  const { tenantId, account, suspense } = params;
  const { rows } = await tx.query<{ id: string; short: string }>(
    `SELECT id, short_of(id) AS short FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND customer_id = $3 AND direction = 'in'
        AND status = 'void' AND ($4::text IS NULL OR event_id = $4)
      ORDER BY id`,
    [tenantId, params.assetId, params.customerId, params.eventId ?? null],
  );
  let left = params.most;
  for (const { id, short } of rows) {
    const amount = BigInt(short) < left ? BigInt(short) : left;
    if (amount <= 0n) continue;
    await post(tx, {
      tenantId,
      reason: 'repayment',
      refType: 'chain_event',
      refId: id,
      legs: [
        { account, amount: -amount },
        { account: suspense, amount },
      ],
    });
    left -= amount;
  }
  return params.most - left;
}

/** What the customer of an account had spent of deposits that were undone, and has not paid back. */
export async function owedBy(db: Queryable, account: string): Promise<bigint> {
  const { rows } = await db.query<{ owed: string }>('SELECT owed($1)', [account]);
  return BigInt(rows[0]!.owed);
}
