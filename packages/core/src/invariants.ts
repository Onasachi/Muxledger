import type { Queryable } from './db.js';

export interface InvariantViolation {
  invariant: string;
  subject: string;
  detail: string;
}

/**
 * Re-derives everything that is cached or implied and reports any disagreement.
 *
 * The triggers are supposed to make each of these impossible. This check does not rely
 * on them, so it also catches a trigger that was dropped, a restore from a bad backup,
 * or an edit made by hand.
 */
export async function checkInvariants(
  db: Queryable,
  tenantId?: string,
): Promise<InvariantViolation[]> {
  const violations: InvariantViolation[] = [];
  const check = async (invariant: string, sql: string) => {
    const { rows } = await db.query<{ subject: string; detail: string }>(
      `SELECT subject::text, detail::text FROM (${sql}) q
        WHERE $1::uuid IS NULL OR tenant_id = $1 LIMIT 100`,
      [tenantId ?? null],
    );
    violations.push(...rows.map((r) => ({ invariant, ...r })));
  };

  await check(
    'every transaction sums to zero per asset',
    `SELECT e.tenant_id, e.txn_id AS subject, 'off by ' || sum(e.amount) AS detail
       FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
      GROUP BY e.tenant_id, e.txn_id, a.asset_id HAVING sum(e.amount) <> 0`,
  );
  await check(
    'every transaction has at least two legs',
    `SELECT tenant_id, txn_id AS subject, count(*) || ' leg' AS detail
       FROM ledger_entries GROUP BY tenant_id, txn_id HAVING count(*) < 2`,
  );
  await check(
    'cached balance equals the sum of entries',
    `SELECT a.tenant_id, a.id AS subject,
            'cached ' || a.balance || ', entries ' || COALESCE(sum(e.amount), 0) AS detail
       FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
      GROUP BY a.id HAVING a.balance <> COALESCE(sum(e.amount), 0)`,
  );
  await check(
    'running balance of the last entry equals the cached balance',
    `SELECT a.tenant_id, a.id AS subject,
            'cached ' || a.balance || ', last entry ' || e.balance_after AS detail
       FROM ledger_accounts a
       JOIN LATERAL (SELECT balance_after FROM ledger_entries x
                      WHERE x.account_id = a.id ORDER BY x.id DESC LIMIT 1) e ON true
      WHERE a.balance <> e.balance_after`,
  );
  await check(
    'held equals the open withdrawals',
    `SELECT a.tenant_id, a.id AS subject,
            'cached ' || a.held || ', open ' || COALESCE(sum(w.amount + w.fee), 0) AS detail
       FROM ledger_accounts a
       LEFT JOIN withdrawals w ON w.account_id = a.id AND w.status IN ('pending','submitted')
      GROUP BY a.id HAVING a.held <> COALESCE(sum(w.amount + w.fee), 0)`,
  );
  await check(
    'customers never have a negative available balance',
    `SELECT tenant_id, id AS subject, 'balance ' || balance || ', held ' || held AS detail
       FROM ledger_accounts WHERE kind = 'customer' AND balance - held < 0`,
  );
  await check(
    'accounts of an asset sum to zero',
    `SELECT tenant_id, asset_id AS subject, 'off by ' || sum(balance) AS detail
       FROM ledger_accounts GROUP BY tenant_id, asset_id HAVING sum(balance) <> 0`,
  );
  await check(
    'every booked chain event moved the ledger exactly once',
    `SELECT c.tenant_id, c.id AS subject,
            c.direction || ' ' || c.amount || ', booked ' || COALESCE(b.amount, 0) AS detail
       FROM chain_events c
       LEFT JOIN LATERAL (
         SELECT sum(-e.amount) AS amount
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE a.kind = 'world' AND e.ref_type = 'chain_event' AND e.ref_id = c.id::text
       ) b ON true
      WHERE (c.status IN ('credited','suspense') AND COALESCE(b.amount, 0) <> c.amount)
         OR (c.status = 'unexpected' AND COALESCE(b.amount, 0) <> -c.amount)
         OR (c.status IN ('ignored','settled') AND b.amount IS NOT NULL)`,
  );
  await check(
    'every confirmed withdrawal was debited exactly once',
    `SELECT w.tenant_id, w.id AS subject, 'booked ' || COALESCE(b.amount, 0) AS detail
       FROM withdrawals w
       LEFT JOIN LATERAL (
         SELECT sum(e.amount) AS amount
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE a.kind = 'world' AND e.ref_type = 'withdrawal' AND e.ref_id = w.id::text
       ) b ON true
      WHERE (w.status = 'confirmed' AND COALESCE(b.amount, 0) <> w.amount)
         OR (w.status <> 'confirmed' AND b.amount IS NOT NULL)`,
  );
  await check(
    'every confirmed withdrawal has exactly one settling event and one landed attempt',
    `SELECT w.tenant_id, w.id AS subject, 'events ' || ev.n || ', landed ' || att.n AS detail
       FROM withdrawals w,
            LATERAL (SELECT count(*) AS n FROM chain_events c
                      WHERE c.withdrawal_id = w.id AND c.status = 'settled') ev,
            LATERAL (SELECT count(*) AS n FROM withdrawal_attempts t
                      WHERE t.withdrawal_id = w.id AND t.state = 'landed') att
      WHERE (w.status = 'confirmed') <> (ev.n = 1 AND att.n = 1)
         OR ev.n > 1 OR att.n > 1`,
  );
  await check(
    'a failed withdrawal has no live authorization',
    `SELECT w.tenant_id, w.id AS subject, 'attempt ' || t.id AS detail
       FROM withdrawals w JOIN withdrawal_attempts t ON t.withdrawal_id = w.id
      WHERE w.status IN ('failed','pending') AND t.state = 'live'`,
  );
  return violations;
}
