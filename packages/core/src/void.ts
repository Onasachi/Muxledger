import type { Asset } from './assets.js';
import { type Actor, audit } from './audit.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { compareAgain } from './event-audit.js';
import { accountId, type Leg, lockAvailable, post } from './ledger.js';

export interface BookedEvent {
  row: string;
  eventId: string;
  direction: 'in' | 'out';
  status: string;
  assetId: string;
  token: string;
  ledger: number;
  txHash: string;
  type: string;
  from: string | null;
  to: string | null;
  amount: bigint;
  toMuxedId: bigint | null;
  customerId: string | null;
  withdrawalId: string | null;
}

/** An event as it was booked. A payment from the pool to itself is one in each direction. */
export async function getBookedEvent(
  db: Queryable,
  tenantId: string,
  eventId: string,
  direction: 'in' | 'out',
): Promise<BookedEvent | null> {
  const { rows } = await db.query<{
    id: string;
    status: string;
    asset_id: string;
    token_c: string;
    ledger_seq: string;
    tx_hash: string;
    event_type: string;
    from_addr: string | null;
    to_addr: string | null;
    amount: string;
    to_muxed_id: string | null;
    customer_id: string | null;
    withdrawal_id: string | null;
  }>(
    `SELECT id, status, asset_id, token_c, ledger_seq, tx_hash, event_type, from_addr, to_addr,
            amount, to_muxed_id, customer_id, withdrawal_id
       FROM chain_events WHERE tenant_id = $1 AND event_id = $2 AND direction = $3
      ORDER BY status = 'void', id DESC LIMIT 1`,
    [tenantId, eventId, direction],
  );
  const r = rows[0];
  return r
    ? {
        row: r.id,
        eventId,
        direction,
        status: r.status,
        assetId: r.asset_id,
        token: r.token_c,
        ledger: Number(r.ledger_seq),
        txHash: r.tx_hash,
        type: r.event_type,
        from: r.from_addr,
        to: r.to_addr,
        amount: BigInt(r.amount),
        toMuxedId: r.to_muxed_id === null ? null : BigInt(r.to_muxed_id),
        customerId: r.customer_id,
        withdrawalId: r.withdrawal_id,
      }
    : null;
}

/**
 * Undoes the booking of an event that never happened: one that an RPC has made up, or got
 * wrong. Whoever calls this has asked the chain.
 *
 * A customer who was credited pays it back as far as they still can. The rest stays in
 * suspense, for somebody to decide who bears it. A payout that never happened comes back
 * into suspense.
 */
export async function voidEvent(
  tx: Tx,
  tenantId: string,
  params: { eventId: string; direction: 'in' | 'out'; reason: string; actor: Actor },
): Promise<{ fromCustomer: bigint; suspense: bigint }> {
  const { eventId, direction, reason, actor } = params;
  await tx.query(
    `SELECT 1 FROM chain_events
      WHERE tenant_id = $1 AND event_id = $2 AND direction = $3 FOR UPDATE`,
    [tenantId, eventId, direction],
  );
  const event = await getBookedEvent(tx, tenantId, eventId, direction);
  if (!event) throw new LedgerError('not_found', 'no such event');
  if (['void', 'ignored'].includes(event.status)) {
    throw new LedgerError('invalid_request', `this event is ${event.status}: it moved nothing`);
  }
  const scope = { tenantId, assetId: event.assetId };
  const world = await accountId(tx, { ...scope, kind: 'world' });
  const suspense = await accountId(tx, { ...scope, kind: 'suspense' });
  const customer =
    direction === 'in' && event.customerId
      ? await accountId(tx, { ...scope, kind: 'customer', customerId: event.customerId })
      : null;
  if (customer) {
    // Once the books match again, they would be paid, with money that never arrived.
    const { rows: queued } = await tx.query<{ id: string }>(
      `SELECT id FROM withdrawals WHERE account_id = $1 AND status = 'pending' ORDER BY id`,
      [customer],
    );
    if (queued.length > 0) {
      const ids = queued.map((w) => w.id);
      throw new LedgerError(
        'invalid_request',
        `the customer has payouts in the queue; cancel them first: ${ids.join(', ')}`,
        { withdrawals: ids },
      );
    }
  }
  await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    [world, suspense, ...(customer ? [customer] : [])],
  ]);

  const back = direction === 'in' ? -event.amount : event.amount;
  let fromCustomer = 0n;
  if (customer) {
    const available = await lockAvailable(tx, customer);
    fromCustomer = available < event.amount ? (available > 0n ? available : 0n) : event.amount;
  }
  const inSuspense = back + fromCustomer;
  const legs: Leg[] = [
    { account: world, amount: -back },
    ...(customer && fromCustomer > 0n ? [{ account: customer, amount: -fromCustomer }] : []),
    ...(inSuspense !== 0n ? [{ account: suspense, amount: inSuspense }] : []),
  ];
  await post(tx, {
    tenantId,
    reason: 'void',
    refType: 'chain_event',
    refId: event.row,
    ledgerSeq: event.ledger,
    note: reason,
    legs,
  });
  await tx.query(`UPDATE chain_events SET status = 'void' WHERE id = $1`, [event.row]);
  await compareAgain(tx, tenantId, event.ledger - 1, event.assetId);
  await audit(tx, tenantId, {
    actor,
    action: 'event.voided',
    target: eventId,
    detail: {
      reason,
      direction,
      was: event.status,
      amount: event.amount.toString(),
      tx_hash: event.txHash,
      customer_id: event.customerId,
      withdrawal_id: event.withdrawalId,
      from_customer: fromCustomer.toString(),
      suspense: inSuspense.toString(),
    },
  });
  return { fromCustomer, suspense: inSuspense };
}

/**
 * Corrects the balance that an asset was listed with, because the RPC had it wrong. Only as
 * long as the books never matched the chain: afterwards, a difference is something that
 * happened.
 */
export async function correctOpening(
  tx: Tx,
  asset: Asset,
  params: { difference: bigint; reason: string; actor: Actor },
): Promise<void> {
  const { rowCount: matched } = await tx.query(
    `SELECT 1 FROM books_proofs WHERE tenant_id = $1 AND asset_id = $2 AND ledger_seq > 0
     UNION ALL
     SELECT 1 FROM reconciliations WHERE tenant_id = $1 AND asset_id = $2 AND status = 'ok'`,
    [asset.tenantId, asset.id],
  );
  if (matched) {
    throw new LedgerError(
      'invalid_request',
      'the books of this asset have matched the chain before, so its opening balance was right',
    );
  }
  const scope = { tenantId: asset.tenantId, assetId: asset.id };
  await post(tx, {
    tenantId: asset.tenantId,
    reason: 'opening',
    refType: 'asset',
    refId: asset.id,
    ledgerSeq: asset.openingLedger,
    note: params.reason,
    legs: [
      { account: await accountId(tx, { ...scope, kind: 'world' }), amount: -params.difference },
      { account: await accountId(tx, { ...scope, kind: 'suspense' }), amount: params.difference },
    ],
  });
  await audit(tx, asset.tenantId, {
    actor: params.actor,
    action: 'asset.opening_corrected',
    target: asset.id,
    detail: { difference: params.difference.toString(), reason: params.reason },
  });
}
