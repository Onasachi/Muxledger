import type { Queryable, Tx } from './db.js';
import { post } from './ledger.js';

/** What suspense has borne of something, and is due from somebody. */
interface Due {
  row: string;
  eventId: string;
  amount: bigint;
}

/**
 * Has a customer pay back what they had spent of deposits that were undone, up to a limit. It
 * goes to suspense, which has borne it.
 *
 * @param eventId if that is credited to them again: all that they had spent of it, whoever else
 * has borne it since. (They get that back from suspense.) Otherwise it is what nobody has borne.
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
  const { tenantId, eventId } = params;
  const { rows } = await tx.query<{ id: string; event_id: string; due: string | null }>(
    `SELECT id, event_id, ${eventId === undefined ? 'short_of(id)' : 'spent_of(id)'} AS due
       FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND customer_id = $3 AND direction = 'in'
        AND status = 'void' AND ($4::text IS NULL OR event_id = $4)
      ORDER BY id`,
    [tenantId, params.assetId, params.customerId, eventId ?? null],
  );
  return sum(await settle(tx, params, rows.map(toDue)));
}

/**
 * Has somebody bear what was lost, up to a limit: what was spent of a deposit that was undone,
 * money that left and was no payout, and fees that had been given away.
 *
 * @param of one event; otherwise of those that the payer is responsible for, and then of all
 * @returns what of which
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
    most: bigint;
    of?: string;
  },
): Promise<Due[]> {
  const { tenantId, assetId, customerId, of } = params;
  const { rows } = await tx.query<{ id: string; event_id: string; due: string }>(
    `SELECT c.id, c.event_id, l.short AS due
       FROM losses($1) l JOIN chain_events c ON c.id = l.event
      WHERE l.asset = $2 AND ($4::text IS NULL OR c.event_id = $4)
      ORDER BY c.direction = 'in' AND c.customer_id IS NOT DISTINCT FROM $3::uuid DESC, c.id`,
    [tenantId, assetId, customerId, of ?? null],
  );
  return settle(tx, params, rows.map(toDue));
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

/** What the customer of an account had spent of deposits that were undone, and nobody has paid back. */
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
  short: bigint;
}

/** What nobody has borne so far, in the order in which it is settled if nobody says otherwise. */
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
  }>(
    `SELECT c.event_id, c.direction, c.status, s.code, s.contract_c, u.id AS customer_id,
            u.external_ref, l.short
       FROM losses($1) l
       JOIN chain_events c ON c.id = l.event
       JOIN assets s ON s.id = c.asset_id
       LEFT JOIN customers u ON u.id = c.customer_id AND c.direction = 'in'
      ORDER BY s.code, s.id, c.id`,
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
  }));
}
