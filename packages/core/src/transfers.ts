import { assertEnabled, resolveAsset } from './assets.js';
import { getCustomer } from './customers.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { accountId, lockAvailable, post } from './ledger.js';

export interface Transfer {
  id: string;
  assetId: string;
  asset: string;
  /** Null when collected fees were moved. */
  fromCustomerId: string | null;
  toCustomerId: string;
  amount: bigint;
  memo: string | null;
  createdAt: Date;
}

/** Literal accepted as the source of a transfer to move collected fees. */
export const FEES = 'fees';

/** Moves money between two customers of the pool. No chain transaction, no fee. */
export async function transfer(
  tx: Tx,
  tenantId: string,
  params: { from: string; to: string; asset: string; amount: bigint; memo?: string },
): Promise<Transfer> {
  const asset = await resolveAsset(tx, tenantId, params.asset);
  assertEnabled(asset);
  const from = params.from === FEES ? null : await getCustomer(tx, tenantId, params.from);
  const to = await getCustomer(tx, tenantId, params.to);
  if (from?.id === to.id) {
    throw new LedgerError('invalid_request', 'cannot transfer to the same customer');
  }
  for (const customer of [from, to]) {
    if (customer?.status === 'disabled') {
      throw new LedgerError('customer_disabled', `customer ${customer.id} is disabled`);
    }
  }

  const scope = { tenantId, assetId: asset.id };
  const source = await accountId(
    tx,
    from ? { ...scope, kind: 'customer', customerId: from.id } : { ...scope, kind: 'fees' },
  );
  const target = await accountId(tx, { ...scope, kind: 'customer', customerId: to.id });

  // Lock both in a fixed order before looking at the balance, so that two opposite
  // transfers cannot deadlock and nothing can change between check and posting.
  await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    [source, target],
  ]);
  const available = await lockAvailable(tx, source);
  if (available < params.amount) throw insufficient(available);

  const id = uuid();
  await post(tx, {
    tenantId,
    txnId: id,
    reason: 'transfer',
    refType: 'transfer',
    refId: id,
    legs: [
      { account: source, amount: -params.amount },
      { account: target, amount: params.amount },
    ],
  });
  await tx.query(
    `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount, memo)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      tenantId,
      asset.id,
      from?.id ?? null,
      to.id,
      params.amount.toString(),
      params.memo ?? null,
    ],
  );
  return getTransfer(tx, tenantId, id);
}

export function insufficient(available: bigint): LedgerError {
  return new LedgerError('insufficient_funds', 'not enough available balance', {
    available: available.toString(),
  });
}

export async function getTransfer(db: Queryable, tenantId: string, id: string): Promise<Transfer> {
  const { rows } = isUuid(id)
    ? await db.query<{
        id: string;
        asset_id: string;
        code: string;
        from_customer_id: string | null;
        to_customer_id: string;
        amount: string;
        memo: string | null;
        created_at: Date;
      }>(
        `SELECT t.id, t.asset_id, s.code, t.from_customer_id, t.to_customer_id, t.amount, t.memo,
                t.created_at
           FROM transfers t JOIN assets s ON s.id = t.asset_id
          WHERE t.tenant_id = $1 AND t.id = $2`,
        [tenantId, id],
      )
    : { rows: [] };
  const r = rows[0];
  if (!r) throw new LedgerError('transfer_not_found', 'no such transfer');
  return {
    id: r.id,
    assetId: r.asset_id,
    asset: r.code,
    fromCustomerId: r.from_customer_id,
    toCustomerId: r.to_customer_id,
    amount: BigInt(r.amount),
    memo: r.memo,
    createdAt: r.created_at,
  };
}
