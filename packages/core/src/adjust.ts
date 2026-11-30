import { resolveAsset } from './assets.js';
import { type Actor, audit } from './audit.js';
import { getCustomer } from './customers.js';
import type { Tx } from './db.js';
import { LedgerError } from './errors.js';
import { derivedUuid, uuid } from './ids.js';
import { type AccountKind, accountId, lockAvailable, post } from './ledger.js';
import { bear, somethingDue } from './repayments.js';
import { cut } from './text.js';
import { FEES, insufficient } from './transfers.js';

export const SUSPENSE = 'suspense';
/** What is paid into suspense, and settles no loss. */
export const NOTHING = 'nothing';

/**
 * Corrects the books with a new entry, between customers, fees and suspense. Nothing else
 * changes, and `world` is out of reach: only the chain can say what the pool holds.
 *
 * This is how the shortfall after a clawback finds someone to bear it, and an opening
 * balance its owner. What is paid into suspense settles what was lost of one event, or nothing.
 * If something was lost, which of the two it is has to be said: nobody bears anything by accident.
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
    /** The event whose loss is borne, or `nothing`. */
    for?: string;
  },
): Promise<{
  txnId: string;
  repeated: boolean;
  /** What of it has settled losses, and of which events. */
  repaid: bigint;
  settled: { eventId: string; amount: bigint }[];
}> {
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
    ...(params.for !== undefined && { for: params.for }),
  };
  const { rows: before } = await tx.query<{
    same: boolean;
    repaid: string | null;
    settled: { event_id: string; amount: string }[] | null;
  }>(
    `SELECT detail @> $2::jsonb AND (detail ->> 'for') IS NOT DISTINCT FROM $3
              -- (That used not to be said. Codes are not names.)
              AND COALESCE(detail ->> 'asset_contract', $4) = $4 AS same,
            detail ->> 'repaid' AS repaid, detail -> 'settled' AS settled
       FROM audit_log WHERE action = 'ledger.adjusted' AND target = $1`,
    [txnId, JSON.stringify(what), params.for ?? null, asset.contract],
  );
  if (before[0]?.same) {
    const settled = (before[0].settled ?? []).map((s) => ({
      eventId: s.event_id,
      amount: BigInt(s.amount),
    }));
    return { txnId, repeated: true, repaid: BigInt(before[0].repaid ?? 0), settled };
  }
  if (before.length > 0) {
    throw new LedgerError('invalid_request', 'this key was used for something else');
  }

  let available = await lockAvailable(tx, source);
  if (params.from === SUSPENSE) {
    // What is waiting to be assigned belongs to whoever sent it. What was lost is missing from
    // what is there, and is not made up for by it.
    const { rows } = await tx.query<{ waiting: string; lost: string }>(
      `SELECT (SELECT COALESCE(sum(amount), 0) FROM chain_events
                WHERE tenant_id = $1 AND asset_id = $2 AND direction = 'in'
                  AND status = 'suspense') AS waiting,
              (SELECT COALESCE(sum(short), 0) FROM losses($1) WHERE asset = $2) AS lost`,
      [tenantId, asset.id],
    );
    available += BigInt(rows[0]!.lost) - BigInt(rows[0]!.waiting);
  }
  if (available < params.amount) throw insufficient(available);

  const eventId = params.for === NOTHING ? undefined : params.for;
  if (eventId !== undefined && params.to !== SUSPENSE) {
    throw new LedgerError('invalid_request', 'what was lost is settled by paying into suspense');
  }
  const scope = { tenantId, assetId: asset.id };
  if (
    params.to === SUSPENSE &&
    params.for === undefined &&
    (await somethingDue(tx, { ...scope, account: source }))
  ) {
    throw new LedgerError(
      'invalid_request',
      `something of ${asset.code} was lost, or is owed (event losses): say which event this is ` +
        `for, or that it is for ${NOTHING}`,
    );
  }
  const borne =
    eventId === undefined
      ? []
      : await bear(tx, {
          ...scope,
          customerId: params.from === FEES ? null : params.from,
          account: source,
          suspense: target,
          amount: params.amount,
          eventId,
        });
  const settled = borne.map((b) => ({ eventId: b.eventId, amount: b.amount }));
  const repaid = settled.reduce((total, { amount }) => total + amount, 0n);
  const amount = params.amount - repaid;
  if (amount > 0n) {
    await post(tx, {
      tenantId,
      txnId,
      reason: 'adjust',
      refType: 'adjustment',
      refId: txnId,
      note: cut(params.reason),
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
      asset_contract: asset.contract,
      reason: params.reason,
      ...(repaid > 0n && {
        repaid: repaid.toString(),
        settled: settled.map((s) => ({ event_id: s.eventId, amount: s.amount.toString() })),
      }),
    },
  });
  return { txnId, repeated: false, repaid, settled };
}
