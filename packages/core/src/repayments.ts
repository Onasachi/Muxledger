import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { post } from './ledger.js';

/** What suspense has borne of something, and is due from somebody. */
interface Due {
  row: string;
  eventId: string;
  amount: bigint;
}

/**
 * Has a customer pay back what they had spent of deposits that were undone, up to a limit. It
 * goes to suspense, which has borne it. (Whoever else has borne it since can be given that.)
 *
 * @param eventId of that one; otherwise of all of them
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
  const { rows } = await tx.query<{ id: string; event_id: string; due: string | null }>(
    `SELECT id, event_id, spent_of(id) AS due FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND customer_id = $3 AND direction = 'in'
        AND status = 'void' AND ($4::text IS NULL OR event_id = $4)
      ORDER BY id`,
    [params.tenantId, params.assetId, params.customerId, params.eventId ?? null],
  );
  return sum(await settle(tx, params, rows.map(toDue)));
}

/**
 * Has somebody bear what was lost of an event: what was spent of a deposit that was undone, money
 * that left and was no payout, or a fee that had been given away. Whoever has spent it pays it
 * back, whoever else has borne it. Anybody else makes up for what is still missing.
 *
 * @returns what of which booking of it
 */
export async function bear(
  tx: Tx,
  params: {
    tenantId: string;
    assetId: string;
    /** Of the payer, if it is a customer. */
    customerId: string | null;
    account: string;
    suspense: string;
    amount: bigint;
    eventId: string;
  },
): Promise<Due[]> {
  const { tenantId, assetId, customerId, eventId, amount } = params;
  const { rows } = await tx.query<{ id: string; event_id: string; due: string | null }>(
    `SELECT id, event_id, CASE WHEN direction = 'in' AND customer_id = $3 THEN spent_of(id)
                               ELSE short_of(id) END AS due
       FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND event_id = $4 AND status IN ('void','unexpected')
      ORDER BY id`,
    [tenantId, assetId, customerId, eventId],
  );
  const dues = rows.map(toDue);
  const due = sum(dues);
  if (due < amount) {
    throw new LedgerError(
      'invalid_request',
      due === 0n
        ? `nothing is missing of event ${eventId}`
        : `no more than ${due} is missing of event ${eventId}`,
    );
  }
  return settle(tx, { ...params, most: amount }, dues);
}

/** Whether there is something that whoever pays into suspense may mean to pay for. */
export async function somethingDue(
  db: Queryable,
  params: { tenantId: string; assetId: string; account: string },
): Promise<boolean> {
  const { rows } = await db.query<{ due: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM losses($1) WHERE asset = $2) OR owed($3) > 0 AS due',
    [params.tenantId, params.assetId, params.account],
  );
  return rows[0]!.due;
}

const toDue = (r: { id: string; event_id: string; due: string | null }): Due => ({
  row: r.id,
  eventId: r.event_id,
  amount: BigInt(r.due ?? 0),
});

const sum = (list: Due[]) => list.reduce((total, { amount }) => total + amount, 0n);

async function settle(
  tx: Tx,
  params: { tenantId: string; account: string; suspense: string; most: bigint },
  dues: Due[],
): Promise<Due[]> {
  const { tenantId, account, suspense } = params;
  const settled: Due[] = [];
  let left = params.most;
  for (const due of dues) {
    let { amount } = due;
    if (amount > left) amount = left;
    if (amount <= 0n) continue;
    await post(tx, {
      tenantId,
      reason: 'repayment',
      refType: 'chain_event',
      refId: due.row,
      legs: [
        { account, amount: -amount },
        { account: suspense, amount },
      ],
    });
    settled.push({ ...due, amount });
    left -= amount;
  }
  return settled;
}

/** What the customer of an account had spent of deposits that were undone, and not paid back. */
export async function owedBy(db: Queryable, account: string): Promise<bigint> {
  const { rows } = await db.query<{ owed: string }>('SELECT owed($1)', [account]);
  return BigInt(rows[0]!.owed);
}

export interface Loss {
  eventId: string;
  what: 'deposit undone' | 'outflow' | 'fee undone';
  asset: string;
  contract: string;
  /** Who had spent it, if it was a deposit. */
  customerId: string | null;
  externalRef: string | null;
  /** What nobody has borne. */
  short: bigint;
  /** What they have not paid back themselves, whoever has borne it. */
  owed: bigint;
  /** Their payouts that hold it, and are not made. What those hold is taken back first. */
  payouts: string[];
}

/** What was lost and nobody has borne, and what is still owed of what somebody has. */
export async function listLosses(db: Queryable, tenantId: string): Promise<Loss[]> {
  const { rows } = await db.query<{
    event_id: string;
    direction: 'in' | 'out';
    status: string;
    code: string;
    contract_c: string;
    customer_id: string | null;
    external_ref: string | null;
    short: string;
    owed: string;
    payouts: string[] | null;
  }>(
    `SELECT l.event_id, l.direction, l.status, s.code, s.contract_c, u.id AS customer_id,
            u.external_ref, l.short, l.owed,
            CASE WHEN l.owed > 0 THEN h.payouts ELSE '{}' END AS payouts
       FROM (SELECT c.*, COALESCE(short_of(c.id), 0) AS short, COALESCE(spent_of(c.id), 0) AS owed
               FROM (SELECT * FROM chain_events WHERE tenant_id = $1 AND status = 'void'
                     UNION ALL
                     SELECT * FROM chain_events WHERE tenant_id = $1 AND status = 'unexpected') c) l
       JOIN assets s ON s.id = l.asset_id
       LEFT JOIN customers u ON u.id = l.customer_id AND l.direction = 'in'
       LEFT JOIN (SELECT a.asset_id, a.customer_id,
                         ARRAY(SELECT payout::text FROM payouts_held_back(a.id)) AS payouts
                    FROM ledger_accounts a
                   WHERE a.tenant_id = $1 AND a.customer_id IS NOT NULL
                     AND EXISTS (SELECT 1 FROM withdrawals w
                                  WHERE w.account_id = a.id AND w.unfunded > 0
                                    AND w.status IN ('pending','submitted'))) h
         ON h.asset_id = l.asset_id AND h.customer_id = u.id
      WHERE l.short > 0 OR l.owed > 0
      ORDER BY s.code, s.id, l.id`,
    [tenantId],
  );
  return rows.map((r) => ({
    eventId: r.event_id,
    what: r.direction === 'in' ? 'deposit undone' : r.status === 'void' ? 'fee undone' : 'outflow',
    asset: r.code,
    contract: r.contract_c,
    customerId: r.customer_id,
    externalRef: r.external_ref,
    short: BigInt(r.short),
    owed: BigInt(r.owed),
    payouts: r.payouts ?? [],
  }));
}
