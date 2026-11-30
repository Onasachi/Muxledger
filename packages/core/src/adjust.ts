import { resolveAsset } from './assets.js';
import { type Actor, audit } from './audit.js';
import { getCustomer } from './customers.js';
import type { Tx } from './db.js';
import { LedgerError } from './errors.js';
import { derivedUuid, uuid } from './ids.js';
import { type AccountKind, accountId, lockAvailable, post } from './ledger.js';
import { repay } from './repayments.js';
import { FEES, insufficient } from './transfers.js';

export const SUSPENSE = 'suspense';

/**
 * Corrects the books with a new entry, between customers, fees and suspense. Nothing else
 * changes, and `world` is out of reach: only the chain can say what the pool holds.
 *
 * This is how the shortfall after a clawback finds someone to bear it, and an opening
 * balance its owner.
 */
export async function adjust(
  tx: Tx,
  tenantId: string,
  params: {
    asset: string;
    /** A customer ID, `fees` or `suspense`. */
    from: string;
    to: string;
    amount: bigint;
    reason: string;
    actor: Actor;
    /** Done once, however often it is asked for. */
    key?: string;
  },
): Promise<{ txnId: string; repeated: boolean; repaid: bigint }> {
  if (params.from === params.to) {
    throw new LedgerError('invalid_request', 'both sides are the same account');
  }
  const asset = await resolveAsset(tx, tenantId, params.asset);
  const find = async (party: string) => {
    const scope = { tenantId, assetId: asset.id };
    if (party === FEES || party === SUSPENSE) {
      const kind: AccountKind = party;
      return accountId(tx, { ...scope, kind });
    }
    const customer = await getCustomer(tx, tenantId, party);
    return accountId(tx, { ...scope, kind: 'customer', customerId: customer.id });
  };
  const source = await find(params.from);
  const target = await find(params.to);
  await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    [source, target],
  ]);

  const txnId = params.key === undefined ? uuid() : derivedUuid(tenantId, 'adjust', params.key);
  const what = {
    asset: asset.code,
    from: params.from,
    to: params.to,
    amount: params.amount.toString(),
  };
  const { rows: before } = await tx.query<{ same: boolean; repaid: string | null }>(
    `SELECT detail @> $2::jsonb AS same, detail ->> 'repaid' AS repaid FROM audit_log
      WHERE action = 'ledger.adjusted' AND target = $1`,
    [txnId, JSON.stringify(what)],
  );
  if (before[0]?.same) {
    return { txnId, repeated: true, repaid: BigInt(before[0].repaid ?? 0) };
  }
  if (before.length > 0) {
    throw new LedgerError('invalid_request', 'this key was used for something else');
  }

  let available = await lockAvailable(tx, source);
  if (params.from === SUSPENSE) {
    // What is waiting to be assigned belongs to whoever sent it.
    const { rows } = await tx.query<{ waiting: string }>(
      `SELECT COALESCE(sum(amount), 0) AS waiting FROM chain_events
        WHERE tenant_id = $1 AND asset_id = $2 AND direction = 'in' AND status = 'suspense'`,
      [tenantId, asset.id],
    );
    available -= BigInt(rows[0]!.waiting);
  }
  if (available < params.amount) throw insufficient(available);

  // Whoever owes something pays that back first.
  const repaid =
    params.to === SUSPENSE && params.from !== FEES
      ? await repay(tx, {
          tenantId,
          assetId: asset.id,
          customerId: params.from,
          account: source,
          suspense: target,
          most: params.amount,
        })
      : 0n;
  const amount = params.amount - repaid;
  if (amount > 0n) {
    await post(tx, {
      tenantId,
      txnId,
      reason: 'adjust',
      refType: 'adjustment',
      refId: txnId,
      note: params.reason,
      legs: [
        { account: source, amount: -amount },
        { account: target, amount },
      ],
    });
  }
  await audit(tx, tenantId, {
    actor: params.actor,
    action: 'ledger.adjusted',
    target: txnId,
    detail: {
      ...what,
      reason: params.reason,
      ...(repaid > 0n && { repaid: repaid.toString() }),
    },
  });
  return { txnId, repeated: false, repaid };
}
