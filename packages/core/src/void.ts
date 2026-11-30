import type { Asset } from './assets.js';
import { resolveAsset } from './assets.js';
import { type Actor, audit } from './audit.js';
import { bookEvent, capRequestedLedgers, newsOf, type PoolEvent } from './chain.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { compareAgain, comparedThrough } from './event-audit.js';
import { accountId, lockAvailable, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { ledgerTotalAt } from './reconciliation.js';
import { getTenant, pauseWithdrawals } from './tenants.js';
import { cut } from './text.js';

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
  /** For what went out: what its transaction is said to have spent. */
  spentNonces: bigint[] | null;
}

/** An event as it was booked. A payment from the pool to itself is one in each direction. */
export async function getBookedEvent(
  db: Queryable,
  tenantId: string,
  eventId: string,
  direction: 'in' | 'out',
): Promise<BookedEvent | null> {
  return (await listBookings(db, tenantId, eventId, direction))[0] ?? null;
}

/** Everything that an event was ever booked as: what it is now, then what was undone. */
export async function listBookings(
  db: Queryable,
  tenantId: string,
  eventId: string,
  direction: 'in' | 'out',
): Promise<BookedEvent[]> {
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
    spent_nonces: string[] | null;
  }>(
    `SELECT id, status, asset_id, token_c, ledger_seq, tx_hash, event_type, from_addr, to_addr,
            amount, to_muxed_id, customer_id, withdrawal_id, spent_nonces
       FROM chain_events WHERE tenant_id = $1 AND event_id = $2 AND direction = $3
      ORDER BY status = 'void', id DESC`,
    [tenantId, eventId, direction],
  );
  return rows.map((r) => ({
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
    spentNonces: r.spent_nonces?.map(BigInt) ?? null,
  }));
}

export interface Voided {
  fromCustomer: bigint;
  suspense: bigint;
  /** Payouts that hold what the customer owes. They are not signed any more. */
  unfunded: string[];
  /** The payout that it had settled. */
  reopened: string | null;
  /** The event in which that was made, if it is known. It is booked as that now. */
  madeIn: string | null;
}

/**
 * Undoes the booking of an event that never happened: one that an RPC has made up, or got
 * wrong. Whoever calls this has asked the chain.
 *
 * A customer who was credited pays it back as far as they still can. The rest stays in
 * suspense, for somebody to decide who bears it, and payouts stop until then. Payouts of that
 * customer which it would have been paid out with are not signed any more. A payout that was
 * not made after all is open again, and becomes what any open payout becomes.
 */
export async function voidEvent(
  tx: Tx,
  tenantId: string,
  params: {
    eventId: string;
    direction: 'in' | 'out';
    reason: string;
    actor: Actor;
    /**
     * For a payout: the event that it was really made in, which is booked as something else. The
     * chain has been asked about that as well.
     */
    madeIn?: string | null;
  },
): Promise<Voided> {
  const { eventId, direction } = params;
  await tx.query(
    `SELECT 1 FROM chain_events
      WHERE tenant_id = $1 AND event_id = $2 AND direction = $3 FOR UPDATE`,
    [tenantId, eventId, direction],
  );
  const event = await getBookedEvent(tx, tenantId, eventId, direction);
  if (!event) throw new LedgerError('not_found', 'no such event');
  if (event.status === 'void') {
    throw new LedgerError('invalid_request', 'this event was undone before');
  }
  if (event.status === 'ignored') {
    // It moved nothing. What it says may have to make way for what really happened.
    await setVoid(tx, event);
    await recordVoid(tx, tenantId, event, params, {});
    return { fromCustomer: 0n, suspense: 0n, unfunded: [], reopened: null, madeIn: null };
  }
  return event.withdrawalId
    ? reopen(tx, tenantId, event, event.withdrawalId, params)
    : takeBack(tx, tenantId, event, params);
}

/** So many are named where they are written down. */
const LISTED = 100;

/** What was received, or left, and was not a payout. */
async function takeBack(
  tx: Tx,
  tenantId: string,
  event: BookedEvent,
  params: { reason: string; actor: Actor },
): Promise<Voided> {
  const { direction } = event;
  const scope = { tenantId, assetId: event.assetId };
  const world = await accountId(tx, { ...scope, kind: 'world' });
  const suspense = await accountId(tx, { ...scope, kind: 'suspense' });
  const customer =
    direction === 'in' && event.customerId
      ? await accountId(tx, { ...scope, kind: 'customer', customerId: event.customerId })
      : null;
  // The order in which everybody takes them: payouts, then accounts.
  const lockOpen = () =>
    tx.query(
      `SELECT 1 FROM withdrawals
        WHERE account_id = $1 AND status IN ('pending','submitted')
        ORDER BY id FOR NO KEY UPDATE`,
      [customer],
    );
  if (customer) await lockOpen();
  await lockAccounts(tx, [world, suspense, ...(customer ? [customer] : [])]);
  // Nobody can ask for another one from here on.
  if (customer) await lockOpen();

  const back = direction === 'in' ? -event.amount : event.amount;
  let fromCustomer = 0n;
  if (customer) {
    const available = await lockAvailable(tx, customer);
    fromCustomer = available < event.amount ? (available > 0n ? available : 0n) : event.amount;
  }
  const inSuspense = back + fromCustomer;
  await post(tx, {
    tenantId,
    reason: 'void',
    refType: 'chain_event',
    refId: event.row,
    ledgerSeq: event.ledger,
    note: cut(params.reason),
    legs: [
      { account: world, amount: -back },
      ...(customer && fromCustomer > 0n ? [{ account: customer, amount: -fromCustomer }] : []),
      ...(inSuspense !== 0n ? [{ account: suspense, amount: inSuspense }] : []),
    ],
  });
  const spent = customer ? event.amount - fromCustomer : 0n;
  // It may be in any of those that are open.
  if (customer && spent > 0n) {
    await tx.query(
      `UPDATE withdrawals SET unfunded = amount + fee
        WHERE account_id = $1 AND status IN ('pending','submitted') AND unfunded < amount + fee`,
      [customer],
    );
  }
  await setVoid(tx, event);
  const unfunded = customer && spent > 0n ? await payoutsHeldBack(tx, customer) : [];
  await recordVoid(tx, tenantId, event, params, {
    from_customer: fromCustomer.toString(),
    suspense: inSuspense.toString(),
    ...(unfunded.length > 0 && {
      unfunded_payouts: unfunded.slice(0, LISTED),
      payouts_without_money: unfunded.length,
    }),
  });
  if (spent > 0n) {
    // Whoever it was passed on to can ask for it, and there is nothing to pay it with.
    const why = `event ${event.eventId} was undone, and ${spent} of it had been spent`;
    await pauseWithdrawals(tx, tenantId, why, params.actor);
  }
  return {
    fromCustomer,
    suspense: inSuspense,
    unfunded,
    reopened: null,
    madeIn: null,
  };
}

/** A payout that was not made, at least not there, is what it was before. */
async function reopen(
  tx: Tx,
  tenantId: string,
  event: BookedEvent,
  withdrawalId: string,
  params: { reason: string; actor: Actor; madeIn?: string | null },
): Promise<Voided> {
  const { rows } = await tx.query<{ status: string; account_id: string; fee: string }>(
    'SELECT status, account_id, fee FROM withdrawals WHERE id = $1 FOR UPDATE',
    [withdrawalId],
  );
  const { status, account_id: account } = rows[0]!;
  if (status !== 'confirmed') throw new Error(`payout ${withdrawalId} is ${status}`);
  const fee = BigInt(rows[0]!.fee);
  const scope = { tenantId, assetId: event.assetId };
  const world = await accountId(tx, { ...scope, kind: 'world' });
  const suspense = await accountId(tx, { ...scope, kind: 'suspense' });
  const fees = await accountId(tx, { ...scope, kind: 'fees' });
  await lockAccounts(tx, [world, suspense, fees, account]);
  // Fees may have been given away. Then somebody has to bear that.
  const kept = await lockAvailable(tx, fees);
  const fromFees = kept < fee ? (kept > 0n ? kept : 0n) : fee;
  const fromSuspense = fee - fromFees;
  await post(tx, {
    tenantId,
    reason: 'void',
    refType: 'chain_event',
    refId: event.row,
    ledgerSeq: event.ledger,
    note: cut(params.reason),
    legs: [
      { account: world, amount: -event.amount },
      { account, amount: event.amount + fee },
      ...(fromFees > 0n ? [{ account: fees, amount: -fromFees }] : []),
      ...(fromSuspense > 0n ? [{ account: suspense, amount: -fromSuspense }] : []),
    ],
  });
  await setVoid(tx, event);
  await recordVoid(tx, tenantId, event, params, {
    from_customer: '0',
    suspense: (-fromSuspense).toString(),
    reopened: true,
  });
  // A signature that is out still is. Of one that was only inferred there is none.
  await tx.query(
    `UPDATE withdrawal_attempts SET state = 'dead', declared_by = $2
      WHERE withdrawal_id = $1 AND state = 'landed' AND func_xdr = ''`,
    [withdrawalId, params.actor],
  );
  const { rowCount: signed } = await tx.query(
    `UPDATE withdrawal_attempts SET state = 'live', closed_at = NULL
      WHERE withdrawal_id = $1 AND state = 'landed'`,
    [withdrawalId],
  );
  await tx.query(
    `UPDATE withdrawals
        SET status = $2, tx_hash = NULL, settled_ledger = NULL, next_attempt_at = now()
      WHERE id = $1`,
    [withdrawalId, signed ? 'submitted' : 'pending'],
  );
  const madeIn = params.madeIn ?? null;
  if (madeIn) {
    const { reason, actor } = params;
    const payout = await bookAsPayout(tx, tenantId, { eventId: madeIn, reason, actor });
    if (payout !== withdrawalId) {
      throw new LedgerError('invalid_request', `event ${madeIn} is another payout`);
    }
  }
  // What it would be paid out with may have been undone while it was not open.
  const { rowCount: owes } = await tx.query(
    `UPDATE withdrawals SET unfunded = amount + fee
      WHERE id = $1 AND status IN ('pending','submitted') AND owed(account_id) > 0`,
    [withdrawalId],
  );
  const unfunded = owes ? await payoutsHeldBack(tx, account) : [];
  const suspenseNow = -fromSuspense;
  return { fromCustomer: 0n, suspense: suspenseNow, unfunded, reopened: withdrawalId, madeIn };
}

/** Payouts that hold what their customer owes, and are not made because of that. */
async function payoutsHeldBack(tx: Tx, account: string): Promise<string[]> {
  const { rows } = await tx.query<{ payout: string }>('SELECT payout FROM payouts_held_back($1)', [
    account,
  ]);
  return rows.map((r) => r.payout);
}

/**
 * Books money that left as the payout that it was. When it was read, that payout was not open:
 * something else had been said to be it, or this database had lost it.
 *
 * @returns the payout
 */
export async function bookAsPayout(
  tx: Tx,
  tenantId: string,
  params: { eventId: string; reason: string; actor: Actor },
): Promise<string> {
  const { eventId } = params;
  const booked = await getBookedEvent(tx, tenantId, eventId, 'out');
  if (!booked) throw new LedgerError('not_found', 'no such event');
  if (booked.status !== 'unexpected') {
    throw new LedgerError('invalid_request', `this event is booked as ${booked.status}`);
  }
  // Payouts first, as everybody does.
  await tx.query(
    `SELECT 1 FROM withdrawals
      WHERE tenant_id = $1 AND nonce = ANY($2::bigint[]) AND status IN ('pending','submitted')
      ORDER BY id FOR NO KEY UPDATE`,
    [tenantId, (booked.spentNonces ?? []).map(String)],
  );
  const which = { ...params, direction: 'out' } as const;
  await voidEvent(tx, tenantId, which);
  await reinstateEvent(tx, tenantId, which);
  const [tenant, asset] = [
    await getTenant(tx, tenantId),
    await resolveAsset(tx, tenantId, booked.assetId),
  ];
  const bookings = await bookEvent(tx, tenant, asset, await asItWasRead(tx, booked));
  const now = await getBookedEvent(tx, tenantId, eventId, 'out');
  if (!bookings.includes('settled') || !now?.withdrawalId) {
    throw new LedgerError('invalid_request', 'this event is not a payout that is open');
  }
  return now.withdrawalId;
}

async function asItWasRead(tx: Tx, booked: BookedEvent): Promise<PoolEvent> {
  const { rows } = await tx.query<{ op_index: number; event_index: number; closed_at: Date }>(
    'SELECT op_index, event_index, closed_at FROM chain_events WHERE id = $1',
    [booked.row],
  );
  const { op_index: opIndex, event_index: eventIndex, closed_at: closedAt } = rows[0]!;
  const { eventId: id, type, from, to, toMuxedId, amount, ledger, txHash, token } = booked;
  const { spentNonces } = booked;
  return {
    ...{ id, type: type as PoolEvent['type'], from, to, toMuxedId, amount, ledger, txHash, token },
    ...{ opIndex, eventIndex, closedAt, spentNonces, asset: null, hasUnusableMuxedId: false },
  };
}

const lockAccounts = (tx: Tx, accounts: string[]) =>
  tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    accounts,
  ]);

const setVoid = (tx: Tx, event: BookedEvent) =>
  tx.query(`UPDATE chain_events SET status = 'void' WHERE id = $1`, [event.row]);

async function recordVoid(
  tx: Tx,
  tenantId: string,
  event: BookedEvent,
  params: { actor: Actor; reason: string },
  what: Record<string, unknown>,
): Promise<void> {
  const { eventId, direction } = event;
  await compareFrom(tx, tenantId, event);
  await capRequestedLedgers(tx, tenantId);
  const detail = {
    reason: params.reason,
    direction,
    was: event.status,
    amount: event.amount.toString(),
    tx_hash: event.txHash,
    customer_id: event.customerId,
    withdrawal_id: event.withdrawalId,
    ...what,
  };
  await audit(tx, tenantId, {
    actor: params.actor,
    action: 'event.voided',
    target: eventId,
    detail,
  });
  // Nobody was told of what was ignored.
  if (event.status !== 'ignored') await announce(tx, tenantId, event, detail);
}

/** Its ledger is compared again, and what comes after it. */
async function compareFrom(tx: Tx, tenantId: string, event: BookedEvent): Promise<void> {
  const { rows } = await tx.query<{ opening_ledger: string }>(
    'SELECT opening_ledger FROM assets WHERE id = $1',
    [event.assetId],
  );
  // (What is in the opening balance is in no comparison.)
  if (event.ledger <= Number(rows[0]!.opening_ledger)) return;
  await compareAgain(tx, tenantId, event.ledger - 1, event.assetId);
}

/** Whoever was told that something happened is told that it did not. */
async function announce(
  tx: Tx,
  tenantId: string,
  event: BookedEvent,
  detail: Record<string, unknown>,
): Promise<void> {
  const { rows } = await tx.query<{ code: string; external_ref: string | null; undone: string }>(
    `SELECT a.code, c.external_ref,
            (SELECT count(*) FROM chain_events v
              WHERE v.tenant_id = $3 AND v.event_id = $4 AND v.direction = $5
                AND v.status = 'void') AS undone
       FROM assets a
       LEFT JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = $2
      WHERE a.id = $1`,
    [event.assetId, event.customerId, tenantId, event.eventId, event.direction],
  );
  const { code, external_ref, undone } = rows[0]!;
  await enqueue(
    tx,
    tenantId,
    'event.voided',
    {
      event_id: event.eventId,
      external_ref,
      asset: code,
      asset_contract: event.token,
      ledger: event.ledger,
      muxed_id: event.toMuxedId?.toString() ?? null,
      ...detail,
    },
    `${event.direction}/${newsOf(event.eventId, Number(undone))}`,
  );
}

/**
 * Takes back that an event was undone. It is booked again when it is read again. Whoever
 * calls this has asked the chain, and it has this event.
 */
export async function reinstateEvent(
  tx: Tx,
  tenantId: string,
  params: {
    eventId: string;
    direction: 'in' | 'out';
    /** Which of its bookings, if it was undone more than once. */
    row?: string;
    reason: string;
    actor: Actor;
  },
): Promise<BookedEvent> {
  const { eventId, direction, reason, actor } = params;
  const bookings = await listBookings(tx, tenantId, eventId, direction);
  const now = bookings.find((b) => b.status !== 'void');
  if (now) {
    throw new LedgerError('invalid_request', `this event is booked as ${now.status}`);
  }
  const event = bookings.find((b) => params.row === undefined || b.row === params.row);
  if (!event) throw new LedgerError('invalid_request', 'no such event, or it was not undone');
  await tx.query('UPDATE chain_events SET void_lifted = true WHERE id = $1', [event.row]);
  await compareFrom(tx, tenantId, event);
  await audit(tx, tenantId, {
    actor,
    action: 'event.reinstated',
    target: eventId,
    detail: { reason, direction },
  });
  return event;
}

/** Events that were undone, and are nothing else now. */
export async function listUndone(
  db: Queryable,
  tenantId: string,
  assetId: string,
): Promise<{ eventId: string; direction: 'in' | 'out' }[]> {
  const { rows } = await db.query<{ event_id: string; direction: 'in' | 'out' }>(
    `SELECT DISTINCT v.event_id, v.direction FROM chain_events v
      WHERE v.tenant_id = $1 AND v.asset_id = $2 AND v.status = 'void'
        AND NOT EXISTS (
          SELECT 1 FROM chain_events n
           WHERE n.tenant_id = v.tenant_id AND n.event_id = v.event_id
             AND n.direction = v.direction AND (n.status <> 'void' OR n.void_lifted))
      ORDER BY v.event_id`,
    [tenantId, assetId],
  );
  return rows.map((r) => ({ eventId: r.event_id, direction: r.direction }));
}

/**
 * Corrects the balance that an asset was listed with, because the RPC had it wrong. Only as
 * long as the books never matched the chain: afterwards, a difference is something that
 * happened. And only if every event in them is the one on the chain: otherwise the difference
 * may be one of those.
 */
export async function correctOpening(
  tx: Tx,
  asset: Asset,
  params: { onChain: bigint; ledgerSeq: number; reason: string; actor: Actor },
): Promise<bigint> {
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
  const world = await accountId(tx, { ...scope, kind: 'world' });
  const suspense = await accountId(tx, { ...scope, kind: 'suspense' });
  await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    [world, suspense],
  ]);
  if ((await comparedThrough(tx, asset)) < params.ledgerSeq) {
    throw new LedgerError(
      'invalid_request',
      `the events up to ledger ${params.ledgerSeq} have not been found to be those on the chain`,
    );
  }
  const total = await ledgerTotalAt(tx, asset.tenantId, asset.id, params.ledgerSeq);
  const difference = params.onChain - total;
  if (difference === 0n) return 0n;
  await post(tx, {
    tenantId: asset.tenantId,
    reason: 'opening',
    refType: 'asset',
    refId: asset.id,
    ledgerSeq: asset.openingLedger,
    note: cut(params.reason),
    legs: [
      { account: world, amount: -difference },
      { account: suspense, amount: difference },
    ],
  });
  await audit(tx, asset.tenantId, {
    actor: params.actor,
    action: 'asset.opening_corrected',
    target: asset.id,
    detail: { difference: difference.toString(), reason: params.reason },
  });
  return difference;
}
