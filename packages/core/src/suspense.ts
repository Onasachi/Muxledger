import { type Actor, audit } from './audit.js';
import { depositData, newsOf } from './chain.js';
import { type Customer, getCustomer, recreateCustomer } from './customers.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { accountId, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { repay } from './repayments.js';

export interface SuspenseItem {
  /**
   * The chain event. Not a number of ours: a database that was restored would give the
   * same number to another deposit.
   */
  id: string;
  /** Orders items, for paging. */
  row: string;
  asset: string;
  contract: string;
  amount: bigint;
  reason: string;
  from: string | null;
  muxedId: bigint | null;
  txHash: string;
  ledger: number;
  eventId: string;
  closedAt: Date;
  /** Set once the item has been assigned. */
  customerId: string | null;
  resolvedAt: Date | null;
}

interface SuspenseRow {
  id: string;
  status: string;
  code: string;
  contract_c: string;
  asset_id: string;
  amount: string;
  detail: string;
  from_addr: string | null;
  to_muxed_id: string | null;
  tx_hash: string;
  ledger_seq: string;
  event_id: string;
  closed_at: Date;
  customer_id: string | null;
  resolved_at: Date | null;
}

const SELECT = `
  SELECT e.id, e.status, s.code, s.contract_c, e.asset_id, e.amount, e.detail, e.from_addr,
         e.to_muxed_id, e.tx_hash, e.ledger_seq, e.event_id, e.closed_at, e.customer_id,
         e.resolved_at
    FROM chain_events e JOIN assets s ON s.id = e.asset_id`;

const fromRow = (r: SuspenseRow): SuspenseItem => ({
  id: r.event_id,
  row: r.id,
  asset: r.code,
  contract: r.contract_c,
  amount: BigInt(r.amount),
  reason: r.detail,
  from: r.from_addr,
  muxedId: r.to_muxed_id === null ? null : BigInt(r.to_muxed_id),
  txHash: r.tx_hash,
  ledger: Number(r.ledger_seq),
  eventId: r.event_id,
  closedAt: r.closed_at,
  customerId: r.customer_id,
  resolvedAt: r.resolved_at,
});

/** Deposits that could not be attributed to a customer, newest first. */
export async function listSuspense(
  db: Queryable,
  tenantId: string,
  params: { limit: number; before?: string; status: 'open' | 'assigned' },
): Promise<SuspenseItem[]> {
  const { rows } = await db.query<SuspenseRow>(
    `${SELECT}
      WHERE e.tenant_id = $1 AND e.direction = 'in'
        AND ${params.status === 'open' ? `e.status = 'suspense'` : 'e.resolved_at IS NOT NULL'}
        AND ($2::bigint IS NULL OR e.id < $2)
      ORDER BY e.id DESC LIMIT $3`,
    [tenantId, params.before ?? null, params.limit],
  );
  return rows.map(fromRow);
}

/**
 * Brings back a customer that this database has lost, and credits what arrived at their
 * address in the meantime.
 */
export async function restoreCustomer(
  tx: Tx,
  tenantId: string,
  params: { externalRef: string; address: string; id?: string; actor: Actor },
): Promise<{ customer: Customer; credited: SuspenseItem[] }> {
  const customer = await recreateCustomer(tx, tenantId, params);
  const { rows } = await tx.query<{ event_id: string }>(
    `SELECT event_id FROM chain_events
      WHERE tenant_id = $1 AND direction = 'in' AND status = 'suspense'
        AND detail = 'unknown_id' AND to_muxed_id = $2
      ORDER BY id`,
    [tenantId, customer.muxedId.toString()],
  );
  const credited: SuspenseItem[] = [];
  for (const { event_id: id } of rows) {
    const { actor } = params;
    credited.push(await assignSuspense(tx, tenantId, { id, customerId: customer.id, actor }));
  }
  return { customer, credited };
}

/** Credits a suspense deposit to a customer. Works once per deposit. */
export async function assignSuspense(
  tx: Tx,
  tenantId: string,
  params: { id: string; customerId: string; actor: Actor },
): Promise<SuspenseItem> {
  const load = async (lock: boolean) => {
    const { rows } = await tx.query<SuspenseRow>(
      `${SELECT} WHERE e.tenant_id = $1 AND e.event_id = $2 AND e.direction = 'in'
          AND e.status <> 'void'
       ${lock ? 'FOR UPDATE OF e' : ''}`,
      [tenantId, params.id],
    );
    return rows[0];
  };

  const item = await load(true);
  if (!item || (item.status !== 'suspense' && item.resolved_at === null)) {
    throw new LedgerError('suspense_not_found', 'no such suspense item');
  }
  if (item.status !== 'suspense') {
    throw new LedgerError('already_assigned', 'this deposit has already been assigned', {
      customer_id: item.customer_id,
    });
  }
  const customer = await getCustomer(tx, tenantId, params.customerId);
  if (customer.status !== 'active') {
    throw new LedgerError('customer_disabled', 'customer is disabled');
  }

  const amount = BigInt(item.amount);
  const scope = { tenantId, assetId: item.asset_id };
  await tx.query(
    `UPDATE chain_events SET status = 'credited', customer_id = $2, resolved_at = now()
      WHERE id = $1`,
    [item.id, customer.id],
  );
  const suspense = await accountId(tx, { ...scope, kind: 'suspense' });
  const account = await accountId(tx, { ...scope, kind: 'customer', customerId: customer.id });
  await post(tx, {
    tenantId,
    reason: 'assignment',
    refType: 'chain_event',
    refId: item.id,
    legs: [
      { account: suspense, amount: -amount },
      { account, amount },
    ],
  });
  // They may have had it before, and spent it.
  const again = { ...scope, customerId: customer.id, eventId: item.event_id };
  await repay(tx, { ...again, account, suspense, most: amount });
  await audit(tx, tenantId, {
    actor: params.actor,
    action: 'suspense.assigned',
    target: item.event_id,
    detail: { customer_id: customer.id, amount: item.amount, asset: item.code },
  });
  await enqueue(
    tx,
    tenantId,
    'deposit.credited',
    {
      customer_id: customer.id,
      external_ref: customer.externalRef,
      ...depositData(
        { code: item.code, contract: item.contract_c },
        {
          amount,
          txHash: item.tx_hash,
          ledger: Number(item.ledger_seq),
          from: item.from_addr,
          toMuxedId: item.to_muxed_id === null ? null : BigInt(item.to_muxed_id),
          id: item.event_id,
        },
      ),
      suspense_id: item.event_id,
    },
    newsOf(item.event_id, await timesUndone(tx, tenantId, item.event_id)),
  );
  return fromRow((await load(false))!);
}

async function timesUndone(tx: Tx, tenantId: string, eventId: string): Promise<number> {
  const { rows } = await tx.query<{ n: string }>(
    `SELECT count(*) AS n FROM chain_events
      WHERE tenant_id = $1 AND event_id = $2 AND direction = 'in' AND status = 'void'`,
    [tenantId, eventId],
  );
  return Number(rows[0]!.n);
}
