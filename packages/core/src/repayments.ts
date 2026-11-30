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
  let most = await owedBy(tx, account);
  if (params.most < most) most = params.most;
  if (most <= 0n) return 0n;
  const { rows } = await tx.query<{ id: string; short: string }>(
    `SELECT id, short_of(id) AS short FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND customer_id = $3 AND direction = 'in'
        AND status = 'void' AND ($4::text IS NULL OR event_id = $4)
      ORDER BY id`,
    [tenantId, params.assetId, params.customerId, params.eventId ?? null],
  );
  let left = most;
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
  return most - left;
}

/** What the customer of an account had spent of deposits that were undone, and has not paid back. */
export async function owedBy(db: Queryable, account: string): Promise<bigint> {
  const { rows } = await db.query<{ owed: string }>('SELECT owed($1)', [account]);
  return BigInt(rows[0]!.owed);
}

export interface Debt {
  customerId: string;
  externalRef: string;
  asset: string;
  contract: string;
  owed: bigint;
}

/** Customers who had spent what turned out never to have arrived. */
export async function listDebts(db: Queryable, tenantId: string): Promise<Debt[]> {
  const { rows } = await db.query<{
    customer_id: string;
    external_ref: string;
    code: string;
    contract_c: string;
    owed: string;
  }>(
    `SELECT d.customer_id, u.external_ref, s.code, s.contract_c, d.owed
       FROM (SELECT a.customer_id, a.asset_id, owed(a.id) AS owed
               FROM (SELECT DISTINCT customer_id, asset_id FROM chain_events
                      WHERE tenant_id = $1 AND status = 'void' AND direction = 'in'
                        AND customer_id IS NOT NULL) c
               JOIN ledger_accounts a ON a.customer_id = c.customer_id AND a.asset_id = c.asset_id) d
       JOIN customers u ON u.id = d.customer_id
       JOIN assets s ON s.id = d.asset_id
      WHERE d.owed > 0
      ORDER BY u.external_ref, s.code`,
    [tenantId],
  );
  return rows.map((r) => ({
    customerId: r.customer_id,
    externalRef: r.external_ref,
    asset: r.code,
    contract: r.contract_c,
    owed: BigInt(r.owed),
  }));
}
