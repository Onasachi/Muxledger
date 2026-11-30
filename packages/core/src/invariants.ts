import { encodeMuxedContract } from '@muxledger/stellar';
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
    'every transaction is about one thing',
    `SELECT tenant_id, txn_id AS subject, min(reason) || ', ' || max(reason) AS detail
       FROM ledger_entries GROUP BY tenant_id, txn_id
     HAVING min(reason) <> max(reason) OR min(ref_type) <> max(ref_type)
         OR min(ref_id) <> max(ref_id)
         OR count(ref_type) NOT IN (0, count(*)) OR count(ref_id) NOT IN (0, count(*))`,
  );
  await check(
    'cached balance equals the sum of entries',
    `SELECT a.tenant_id, a.id AS subject,
            'cached ' || a.balance || ', entries ' || COALESCE(sum(e.amount), 0) AS detail
       FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
      GROUP BY a.id HAVING a.balance <> COALESCE(sum(e.amount), 0)`,
  );
  await check(
    'every entry has the balance that follows from those before it',
    `SELECT tenant_id, id AS subject, 'balance ' || balance_after || ', sum ' || running AS detail
       FROM (SELECT tenant_id, id, balance_after,
                    sum(amount) OVER (PARTITION BY account_id ORDER BY id) AS running
               FROM ledger_entries) q
      WHERE balance_after <> running AND id >= first_ordered_entry()`,
  );
  await check(
    'every entry is the one that was written',
    `SELECT tenant_id, id AS subject, reason AS detail
       FROM (SELECT e.tenant_id, e.id, e.reason, e.hash,
                    ledger_entry_hash(
                      lag(e.hash, 1, '\\x'::bytea) OVER (PARTITION BY e.account_id ORDER BY e.id),
                      e) AS expected
               FROM ledger_entries e) q
      WHERE hash <> expected`,
  );
  await check(
    'the head of an account is its last entry',
    `SELECT a.tenant_id, a.id AS subject, a.kind AS detail
       FROM ledger_accounts a
       LEFT JOIN LATERAL (SELECT hash FROM ledger_entries x
                           WHERE x.account_id = a.id ORDER BY x.id DESC LIMIT 1) e ON true
      WHERE a.head <> COALESCE(e.hash, '\\x'::bytea)`,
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
       LEFT JOIN (
         SELECT e.ref_id, sum(-e.amount) AS amount
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE a.kind = 'world' AND e.ref_type = 'chain_event'
          GROUP BY e.ref_id
       ) b ON b.ref_id = c.id::text
      WHERE (c.status IN ('credited','suspense') AND COALESCE(b.amount, 0) <> c.amount)
         OR (c.status = 'unexpected' AND COALESCE(b.amount, 0) <> -c.amount)
         OR (c.status IN ('ignored','settled') AND b.amount IS NOT NULL)
         -- What was undone adds up to nothing. (A payout was booked as such, not as an event.)
         OR (c.status = 'void'
             AND COALESCE(b.amount, 0) <> CASE WHEN c.withdrawal_id IS NULL THEN 0 ELSE c.amount END)`,
  );
  await check(
    'world moved only for what came from the chain',
    `SELECT e.tenant_id, e.id AS subject, e.reason || ' ' || e.amount AS detail
       FROM ledger_entries e
       JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'world'
       LEFT JOIN chain_events c ON e.ref_type = 'chain_event' AND c.id::text = e.ref_id
                               AND c.tenant_id = e.tenant_id AND c.asset_id = a.asset_id
       LEFT JOIN withdrawals w ON e.ref_type = 'withdrawal' AND w.id::text = e.ref_id
                              AND w.tenant_id = e.tenant_id AND w.asset_id = a.asset_id
       LEFT JOIN assets s ON e.ref_type = 'asset' AND s.id::text = e.ref_id AND s.id = a.asset_id
      WHERE NOT COALESCE(CASE e.reason
              WHEN 'deposit' THEN c.direction = 'in' AND e.amount = -c.amount
                                  AND e.ledger_seq = c.ledger_seq AND c.status <> 'ignored'
              WHEN 'outflow' THEN c.direction = 'out' AND e.amount = c.amount
                                  AND e.ledger_seq = c.ledger_seq AND c.status <> 'settled'
              WHEN 'withdrawal' THEN e.amount = w.amount AND EXISTS (
                SELECT 1 FROM chain_events x
                 WHERE x.withdrawal_id = w.id AND x.ledger_seq = e.ledger_seq)
              WHEN 'opening' THEN e.ledger_seq = s.opening_ledger
              WHEN 'void' THEN c.status = 'void' AND e.ledger_seq = c.ledger_seq
                               AND e.amount = CASE c.direction WHEN 'in' THEN c.amount
                                                               ELSE -c.amount END
            END, false)`,
  );
  await check(
    'every entry is on the account, and of the amount, that follows from what happened',
    `SELECT e.tenant_id, e.id AS subject, e.reason || ' ' || e.amount || ' on ' || a.kind AS detail
       FROM ledger_entries e
       JOIN ledger_accounts a ON a.id = e.account_id
       LEFT JOIN chain_events c ON e.ref_type = 'chain_event' AND c.id::text = e.ref_id
                               AND c.tenant_id = e.tenant_id AND c.asset_id = a.asset_id
       LEFT JOIN withdrawals w ON e.ref_type = 'withdrawal' AND w.id::text = e.ref_id
                              AND w.tenant_id = e.tenant_id AND w.asset_id = a.asset_id
      WHERE NOT COALESCE(CASE e.reason
              WHEN 'deposit' THEN c.direction = 'in' AND CASE a.kind
                WHEN 'world' THEN e.amount = -c.amount
                WHEN 'customer' THEN e.amount = c.amount AND c.resolved_at IS NULL
                                     AND c.customer_id = a.customer_id
                WHEN 'suspense' THEN e.amount = c.amount
                                     AND (c.customer_id IS NULL OR c.resolved_at IS NOT NULL)
                ELSE false END
              WHEN 'outflow' THEN c.direction = 'out' AND CASE a.kind
                WHEN 'world' THEN e.amount = c.amount
                WHEN 'suspense' THEN e.amount = -c.amount
                ELSE false END
              WHEN 'assignment' THEN c.direction = 'in' AND c.resolved_at IS NOT NULL AND CASE a.kind
                WHEN 'suspense' THEN e.amount = -c.amount
                WHEN 'customer' THEN e.amount = c.amount AND c.customer_id = a.customer_id
                ELSE false END
              WHEN 'withdrawal' THEN (a.kind = 'world' AND e.amount = w.amount)
                                  OR (a.id = w.account_id AND e.amount = -w.amount)
              WHEN 'fee' THEN (a.kind = 'fees' AND e.amount = w.fee)
                           OR (a.id = w.account_id AND e.amount = -w.fee)
              WHEN 'opening' THEN a.kind IN ('world','suspense')
              WHEN 'void' THEN a.kind IN ('world','suspense')
                            OR (a.kind = 'fees' AND c.withdrawal_id IS NOT NULL)
                            OR a.customer_id = c.customer_id OR a.id = w.account_id
              WHEN 'repayment' THEN c.status IN ('void','unexpected') AND CASE a.kind
                WHEN 'suspense' THEN e.amount > 0
                WHEN 'world' THEN false
                ELSE e.amount < 0 END
              ELSE true
            END, false)`,
  );
  await check(
    'nobody has borne more of something than was lost',
    // (Its customer, when they were credited again, and somebody else before.)
    `SELECT c.tenant_id, c.id AS subject, 'lost ' || l.lost || ', borne by the customer ' || l.own
            || ', by others ' || l.others AS detail
       FROM chain_events c
      CROSS JOIN LATERAL (
         SELECT COALESCE(-sum(e.amount) FILTER (WHERE e.reason IN ('outflow','void')
                                                  AND e.amount < 0), 0) AS lost,
                COALESCE(sum(e.amount) FILTER (WHERE e.reason = 'repayment' AND o.own), 0) AS own,
                COALESCE(sum(e.amount) FILTER (WHERE e.reason = 'repayment' AND NOT o.own), 0) AS others
           FROM ledger_entries e
           JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'suspense'
          CROSS JOIN LATERAL (
             SELECT COALESCE(bool_or(b.customer_id = c.customer_id), false) AS own
               FROM ledger_entries x JOIN ledger_accounts b ON b.id = x.account_id
              WHERE x.txn_id = e.txn_id AND x.reason = 'repayment') o
          WHERE e.ref_type = 'chain_event' AND e.ref_id = c.id::text) l
      WHERE c.status IN ('void','unexpected')
        AND (l.own > l.lost OR l.others > l.lost)`,
  );
  await check(
    'nobody has what they owe for',
    `SELECT DISTINCT c.tenant_id, c.id AS subject, 'spent ' || d.spent || ', repaid ' || d.repaid AS detail
       FROM chain_events v
       JOIN chain_events c ON c.tenant_id = v.tenant_id AND c.event_id = v.event_id
                          AND c.direction = 'in' AND c.status = 'credited'
                          AND c.customer_id = v.customer_id
      CROSS JOIN LATERAL (
         SELECT COALESCE(sum(-s.amount) FILTER (WHERE s.reason = 'void'), 0) AS spent,
                COALESCE(sum(s.amount) FILTER (WHERE s.reason = 'repayment'), 0)
                  -- (Before that was said, others may have paid it, or nobody may know.)
                  + (SELECT sum(GREATEST(y.paid_before, y.covered_before)) FROM chain_events y
                      WHERE y.tenant_id = v.tenant_id AND y.event_id = v.event_id
                        AND y.direction = 'in' AND y.status = 'void'
                        AND y.customer_id = v.customer_id) AS repaid
           FROM chain_events x
           JOIN ledger_entries s ON s.ref_type = 'chain_event' AND s.ref_id = x.id::text
           JOIN ledger_accounts a ON a.id = s.account_id AND a.kind = 'suspense'
          WHERE x.tenant_id = v.tenant_id AND x.event_id = v.event_id AND x.direction = 'in'
            AND x.status = 'void' AND x.customer_id = v.customer_id
            AND (s.reason = 'void' OR EXISTS (
                  SELECT 1 FROM ledger_entries o JOIN ledger_accounts b ON b.id = o.account_id
                   WHERE o.txn_id = s.txn_id AND b.customer_id = v.customer_id))) d
      WHERE v.status = 'void' AND v.direction = 'in' AND v.customer_id IS NOT NULL
        AND d.repaid < LEAST(d.spent, c.amount)`,
  );
  await check(
    'whoever has borne what others had spent was charged by somebody',
    `SELECT c.tenant_id, c.id AS subject, 'borne ' || b.amount || ', charged ' || COALESCE(a.amount, 0) AS detail
       FROM (SELECT e.ref_id, sum(e.amount) AS amount
               FROM ledger_entries e
               JOIN ledger_accounts s ON s.id = e.account_id AND s.kind = 'suspense'
               JOIN chain_events x ON x.id = e.ref_id::bigint
              WHERE e.ref_type = 'chain_event' AND e.reason = 'repayment'
                AND NOT EXISTS (
                  SELECT 1 FROM ledger_entries o JOIN ledger_accounts p ON p.id = o.account_id
                   WHERE o.txn_id = e.txn_id AND p.customer_id = x.customer_id AND x.direction = 'in')
              GROUP BY e.ref_id) b
       JOIN chain_events c ON c.id = b.ref_id::bigint
       LEFT JOIN (SELECT l.tenant_id, s ->> 'event_id' AS event_id, sum((s ->> 'amount')::numeric) AS amount
                    FROM audit_log l
                   CROSS JOIN LATERAL jsonb_array_elements(
                     CASE jsonb_typeof(l.detail -> 'settled') WHEN 'array' THEN l.detail -> 'settled'
                                                              ELSE '[]' END) s
                   WHERE l.action = 'ledger.adjusted'
                   GROUP BY 1, 2) a ON a.tenant_id = c.tenant_id AND a.event_id = c.event_id
      WHERE COALESCE(a.amount, 0) < b.amount`,
  );
  await check(
    'what was settled before there were names for it is what was found then',
    `SELECT c.tenant_id, c.id AS subject,
            'covered ' || c.covered_before || ', paid ' || c.paid_before AS detail
       FROM chain_events c
       LEFT JOIN audit_log l ON l.tenant_id = c.tenant_id AND l.action = 'event.settled_before'
                            AND l.target = c.id::text
      WHERE c.covered_before <> COALESCE((l.detail ->> 'covered')::numeric, 0)
         OR c.paid_before <> COALESCE((l.detail ->> 'paid')::numeric, 0)`,
  );
  await check(
    'every number is one',
    `SELECT tenant_id, id::text AS subject, 'balance or hold of an account' AS detail
       FROM ledger_accounts WHERE balance = 'NaN' OR held = 'NaN'
     UNION ALL
     SELECT tenant_id, id::text, 'entry' FROM ledger_entries
      WHERE amount = 'NaN' OR balance_after = 'NaN'
     UNION ALL
     SELECT tenant_id, id::text, 'withdrawal' FROM withdrawals
      WHERE amount = 'NaN' OR fee = 'NaN' OR unfunded = 'NaN'
     UNION ALL
     SELECT tenant_id, id::text, 'transfer' FROM transfers WHERE amount = 'NaN'
     UNION ALL
     SELECT tenant_id, id::text, 'event' FROM chain_events
      WHERE amount = 'NaN' OR to_muxed_id = 'NaN' OR covered_before = 'NaN' OR paid_before = 'NaN'
         OR array_position(spent_nonces, NULL) IS NOT NULL
     UNION ALL
     SELECT tenant_id, id::text, 'customer' FROM customers WHERE muxed_id = 'NaN'
     UNION ALL
     SELECT tenant_id, asset_id::text, 'proof' FROM books_proofs WHERE balance = 'NaN'
     UNION ALL
     SELECT tenant_id, id::text, 'reconciliation' FROM reconciliations
      WHERE on_chain = 'NaN' OR ledger_total = 'NaN'`,
  );
  await check(
    'what was ignored moved nothing',
    `SELECT c.tenant_id, c.id AS subject, c.direction || ' ' || c.amount AS detail
       FROM chain_events c JOIN assets s ON s.id = c.asset_id
      WHERE c.status = 'ignored' AND c.amount > 0 AND c.ledger_seq > s.opening_ledger`,
  );
  await check(
    'an opening balance is the one that was found',
    `SELECT s.tenant_id, s.id AS subject,
            'found ' || found.amount || ', booked ' || booked.amount AS detail
       FROM assets s
      CROSS JOIN LATERAL (
        SELECT sum(CASE l.action WHEN 'asset.added' THEN l.detail ->> 'opening_balance'
                                 ELSE l.detail ->> 'difference' END::numeric) AS amount
          FROM audit_log l
         WHERE l.tenant_id = s.tenant_id AND l.target = s.id::text
           AND l.action IN ('asset.added','asset.opening_corrected')) found
      CROSS JOIN LATERAL (
        SELECT COALESCE(-sum(e.amount), 0) AS amount
          FROM ledger_entries e
          JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'world'
         WHERE e.ref_type = 'asset' AND e.ref_id = s.id::text AND e.reason = 'opening') booked
      WHERE found.amount IS NOT NULL AND found.amount <> booked.amount`,
  );
  await check(
    'what happened once is booked once, on two accounts',
    // (A payout as often as it was said to have been made.)
    `SELECT e.tenant_id, e.ref_id AS subject, e.reason || ' ' || count(*) AS detail
       FROM ledger_entries e
       LEFT JOIN (SELECT withdrawal_id::text AS id, count(*) AS times FROM chain_events
                   WHERE withdrawal_id IS NOT NULL GROUP BY withdrawal_id) w
         ON w.id = e.ref_id AND e.reason IN ('withdrawal','fee')
      WHERE e.reason IN ('deposit','outflow','assignment','withdrawal','fee')
      GROUP BY e.tenant_id, e.ref_type, e.ref_id, e.reason, w.times
     HAVING count(*) <> 2 * COALESCE(w.times, 1) OR count(DISTINCT e.account_id) <> 2
         OR count(DISTINCT e.txn_id) <> COALESCE(w.times, 1)`,
  );
  await check(
    'every deposit was credited to whom it was for',
    `SELECT c.tenant_id, c.id AS subject,
            c.amount || ' to ' || c.customer_id || ', credited ' || COALESCE(b.amount, 0) AS detail
       FROM chain_events c
       JOIN customers u ON u.id = c.customer_id
       LEFT JOIN (
         SELECT e.ref_id, a.customer_id, a.asset_id, sum(e.amount) AS amount
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE e.ref_type = 'chain_event' AND e.reason IN ('deposit','assignment')
            AND a.kind = 'customer'
          GROUP BY e.ref_id, a.customer_id, a.asset_id
       ) b ON b.ref_id = c.id::text AND b.customer_id = c.customer_id AND b.asset_id = c.asset_id
      WHERE c.direction = 'in' AND c.status = 'credited'
        AND (COALESCE(b.amount, 0) <> c.amount
             OR (c.resolved_at IS NULL AND u.muxed_id IS DISTINCT FROM c.to_muxed_id))`,
  );
  await check(
    'every confirmed withdrawal was debited exactly once, with its fee',
    `SELECT w.tenant_id, w.id AS subject,
            'debited ' || COALESCE(b.paid, 0) || ', fee ' || COALESCE(b.fee, 0) AS detail
       FROM withdrawals w
       LEFT JOIN LATERAL (
         SELECT sum(-e.amount) FILTER (WHERE e.reason = 'withdrawal' AND e.account_id = w.account_id)
                  AS paid,
                sum(e.amount) FILTER (WHERE e.reason = 'withdrawal' AND a.kind = 'world') AS left_pool,
                sum(-e.amount) FILTER (WHERE e.reason = 'fee' AND e.account_id = w.account_id) AS fee,
                sum(e.amount) FILTER (WHERE e.reason = 'fee' AND a.kind = 'fees') AS kept,
                count(*) AS n
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE e.ref_type = 'withdrawal' AND e.ref_id = w.id::text AND e.reason <> 'void'
       ) b ON true
      CROSS JOIN LATERAL (SELECT count(*) AS n FROM chain_events c WHERE c.withdrawal_id = w.id) ev
      WHERE (COALESCE(b.paid, 0), COALESCE(b.left_pool, 0), COALESCE(b.fee, 0), COALESCE(b.kept, 0))
              <> (ev.n * w.amount, ev.n * w.amount, ev.n * w.fee, ev.n * w.fee)
         OR (w.status = 'confirmed' AND ev.n = 0)`,
  );
  await check(
    'what a payout cost came back when it turned out not to have been made',
    `SELECT c.tenant_id, c.id AS subject, 'withdrawal ' || w.id AS detail
       FROM chain_events c
       JOIN withdrawals w ON w.id = c.withdrawal_id
      CROSS JOIN LATERAL (
         SELECT COALESCE(sum(e.amount) FILTER (WHERE e.account_id = w.account_id), 0) AS customer,
                COALESCE(sum(e.amount) FILTER (WHERE a.kind = 'suspense'), 0) AS suspense
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE e.ref_type = 'chain_event' AND e.ref_id = c.id::text AND e.reason = 'void') b
      -- (It used to stay confirmed, and come back to suspense.)
      WHERE c.status = 'void' AND b.customer <> w.amount + w.fee
        AND NOT (b.customer = 0 AND b.suspense = w.amount)`,
  );
  await check(
    'every confirmed withdrawal has exactly one settling event and one landed attempt',
    `SELECT w.tenant_id, w.id AS subject, 'events ' || ev.n || ', landed ' || att.n AS detail
       FROM withdrawals w,
            LATERAL (SELECT count(*) FILTER (WHERE c.status = 'settled') AS n, count(*) AS ever
                       FROM chain_events c WHERE c.withdrawal_id = w.id) ev,
            LATERAL (SELECT count(*) AS n FROM withdrawal_attempts t
                      WHERE t.withdrawal_id = w.id AND t.state = 'landed') att
      WHERE CASE WHEN w.status <> 'confirmed' THEN (ev.n, att.n) <> (0, 0)
                 -- (Undone when that did not open it again.)
                 ELSE att.n <> 1 OR ev.n <> CASE ev.ever WHEN 1 THEN ev.n ELSE 1 END END`,
  );
  await check(
    'every settling event is the payout it settled',
    `SELECT c.tenant_id, c.id AS subject, 'withdrawal ' || w.id AS detail
       FROM chain_events c JOIN withdrawals w ON w.id = c.withdrawal_id
      WHERE w.tenant_id <> c.tenant_id OR w.asset_id <> c.asset_id OR w.amount <> c.amount
         OR (c.event_type <> 'burn' AND c.to_addr IS DISTINCT FROM w.destination_base)
         OR (c.status = 'settled'
             AND (w.settled_ledger, w.tx_hash) IS DISTINCT FROM (c.ledger_seq, c.tx_hash))
         OR NOT (w.nonce = ANY(COALESCE(c.spent_nonces, ARRAY[w.nonce])))`,
  );
  await check(
    'a withdrawal is submitted exactly while an authorization is live',
    `SELECT w.tenant_id, w.id AS subject, w.status AS detail
       FROM withdrawals w
      WHERE (w.status = 'submitted') <> EXISTS (
              SELECT 1 FROM withdrawal_attempts t
               WHERE t.withdrawal_id = w.id AND t.state = 'live')`,
  );
  await check(
    'every transfer moved what it says between those it names',
    `SELECT t.tenant_id, t.id AS subject, 'entries ' || b.n AS detail
       FROM transfers t, LATERAL (
         SELECT count(*) AS n,
                count(*) FILTER (WHERE e.amount = -t.amount AND a.asset_id = t.asset_id
                  AND CASE WHEN t.from_customer_id IS NULL THEN a.kind = 'fees'
                           ELSE a.customer_id = t.from_customer_id END) AS taken,
                count(*) FILTER (WHERE e.amount = t.amount AND a.asset_id = t.asset_id
                  AND a.customer_id = t.to_customer_id) AS given
           FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
          WHERE e.txn_id = t.id
       ) b
      WHERE (b.n, b.taken, b.given) <> (2, 1, 1)`,
  );
  await check(
    'every entry says why, and that is so',
    `SELECT e.tenant_id, e.id AS subject, e.reason AS detail
       FROM ledger_entries e
      WHERE CASE e.reason
              WHEN 'transfer' THEN NOT EXISTS (
                SELECT 1 FROM transfers t WHERE t.id = e.txn_id AND t.tenant_id = e.tenant_id)
              WHEN 'adjust' THEN NOT EXISTS (
                SELECT 1 FROM audit_log l WHERE l.tenant_id = e.tenant_id
                   AND l.action = 'ledger.adjusted' AND l.target = e.ref_id)
              WHEN 'assignment' THEN NOT EXISTS (
                SELECT 1 FROM chain_events c WHERE c.id::text = e.ref_id
                   AND c.tenant_id = e.tenant_id AND c.resolved_at IS NOT NULL
                   AND abs(e.amount) = c.amount)
              WHEN 'fee' THEN NOT EXISTS (
                SELECT 1 FROM withdrawals w JOIN chain_events x ON x.withdrawal_id = w.id
                 WHERE w.id::text = e.ref_id AND w.tenant_id = e.tenant_id
                   AND abs(e.amount) = w.fee)
              WHEN 'void' THEN NOT CASE e.ref_type
                WHEN 'withdrawal' THEN EXISTS (
                  SELECT 1 FROM withdrawals w WHERE w.id::text = e.ref_id
                     AND w.tenant_id = e.tenant_id AND w.status = 'failed'
                     AND abs(e.amount) <= w.unfunded)
                ELSE EXISTS (
                  SELECT 1 FROM audit_log l JOIN chain_events c ON c.event_id = l.target
                   WHERE l.tenant_id = e.tenant_id AND l.action = 'event.voided'
                     AND c.tenant_id = e.tenant_id AND c.id::text = e.ref_id)
              END
              ELSE false
            END`,
  );
  violations.push(...(await wrongAddresses(db, tenantId)));
  return violations;
}

/** Addresses that do not lead to the ID of the customer they belong to. */
async function wrongAddresses(db: Queryable, tenantId?: string): Promise<InvariantViolation[]> {
  const violations: InvariantViolation[] = [];
  for (let last = '00000000-0000-0000-0000-000000000000'; ; ) {
    const { rows } = await db.query<{
      id: string;
      account_c: string;
      muxed_id: string;
      address_w: string;
    }>(
      `SELECT c.id, t.account_c, c.muxed_id, c.address_w
         FROM customers c JOIN tenants t ON t.id = c.tenant_id
        WHERE c.id > $1 AND ($2::uuid IS NULL OR c.tenant_id = $2) AND c.muxed_id <> 'NaN'
        ORDER BY c.id LIMIT 5000`,
      [last, tenantId ?? null],
    );
    for (const r of rows) {
      if (encodeMuxedContract(r.account_c, BigInt(r.muxed_id)) !== r.address_w) {
        const invariant = 'every deposit address leads to its customer';
        violations.push({ invariant, subject: r.id, detail: r.address_w });
      }
    }
    if (rows.length < 5_000) return violations;
    last = rows.at(-1)!.id;
  }
}

/**
 * A digest of everything that was ever booked, up to an entry. Kept somewhere else, it shows
 * later whether any of that has been changed: `<entry>:<hash>`.
 */
export async function booksDigest(
  db: Queryable,
  tenantId?: string,
  through?: string,
): Promise<string> {
  const last = through ?? (await lastEntry(db));
  const { rows } = await db.query<{ digest: string | null }>(
    // In parts, so that no value becomes too large.
    `SELECT encode(sha256(string_agg(part, ''::bytea ORDER BY bucket)), 'hex') AS digest
       FROM (
         SELECT bucket, sha256(string_agg(uuid_send(account_id) || hash, ''::bytea
                                          ORDER BY account_id)) AS part
           FROM (
             SELECT DISTINCT ON (account_id) account_id, hash,
                    get_byte(sha256(uuid_send(account_id)), 0) AS bucket
               FROM ledger_entries
              WHERE id <= $1 AND ($2::uuid IS NULL OR tenant_id = $2)
              ORDER BY account_id, id DESC
           ) heads
          GROUP BY bucket
       ) parts`,
    [last, tenantId ?? null],
  );
  return `${last}:${rows[0]!.digest ?? ''}`;
}

/** The last entry before which none can appear any more. */
async function lastEntry(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ last: string }>('SELECT last_settled_entry() AS last');
  return rows[0]!.last;
}
