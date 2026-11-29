import type { Asset } from './assets.js';
import { type Actor, audit } from './audit.js';
import { capRequestedLedgers, newsOf } from './chain.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { compareAgain, comparedThrough } from './event-audit.js';
import { accountId, type Leg, lockAvailable, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { ledgerTotalAt } from './reconciliation.js';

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
  /** Payouts that the customer could not have afforded. They are not signed any more. */
  unfunded: string[];
}

/**
 * Undoes the booking of an event that never happened: one that an RPC has made up, or got
 * wrong. Whoever calls this has asked the chain.
 *
 * A customer who was credited pays it back as far as they still can. The rest stays in
 * suspense, for somebody to decide who bears it, and payouts of that customer which it would
 * have been paid out with are not signed any more. A payout that never happened comes back into
 * suspense.
 */
export async function voidEvent(
  tx: Tx,
  tenantId: string,
  params: {
    eventId: string;
    direction: 'in' | 'out';
    reason: string;
    actor: Actor;
    /** How long signatures live. */
    signatureLedgers?: number;
    /** For a payout: what the chain says about its nonce, and when. */
    payout?: { spent: boolean; ledger: number };
  },
): Promise<Voided> {
  const { eventId, direction, reason, actor } = params;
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
  if (event.withdrawalId) {
    await assertOver(tx, tenantId, event, params.signatureLedgers ?? 60, params.payout);
  }
  if (event.status === 'ignored') {
    // It moved nothing. What it says may have to make way for what really happened.
    await markVoid(tx, tenantId, event, { actor, reason, detail: { was: event.status } });
    return { fromCustomer: 0n, suspense: 0n, unfunded: [] };
  }
  const scope = { tenantId, assetId: event.assetId };
  const world = await accountId(tx, { ...scope, kind: 'world' });
  const suspense = await accountId(tx, { ...scope, kind: 'suspense' });
  const customer =
    direction === 'in' && event.customerId
      ? await accountId(tx, { ...scope, kind: 'customer', customerId: event.customerId })
      : null;
  // The order in which everybody takes them: payouts, then accounts.
  const open = async () =>
    (
      await tx.query<{ id: string; status: string; funded: string }>(
        `SELECT id, status, amount + fee - unfunded AS funded FROM withdrawals
          WHERE account_id = $1 AND status IN ('pending','submitted')
          ORDER BY id FOR NO KEY UPDATE`,
        [customer],
      )
    ).rows;
  if (customer) await open();
  await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    [world, suspense, ...(customer ? [customer] : [])],
  ]);
  // Nobody can ask for another one from here on. First those that can be stopped for certain,
  // and of those the last that was asked for.
  const payouts = customer ? (await open()).reverse() : [];
  const queued = payouts.filter((w) => w.status === 'pending');
  const signed = payouts.filter((w) => w.status !== 'pending');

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
  const unfunded: string[] = [];
  let short = customer ? event.amount - fromCustomer : 0n;
  for (const { id, funded } of [...queued, ...signed]) {
    const part = short < BigInt(funded) ? short : BigInt(funded);
    if (part <= 0n) continue;
    await tx.query('UPDATE withdrawals SET unfunded = unfunded + $2 WHERE id = $1', [
      id,
      part.toString(),
    ]);
    unfunded.push(id);
    short -= part;
  }
  await markVoid(tx, tenantId, event, {
    actor,
    reason,
    detail: {
      was: event.status,
      from_customer: fromCustomer.toString(),
      suspense: inSuspense.toString(),
      ...(unfunded.length > 0 && { unfunded_payouts: unfunded }),
    },
  });
  return { fromCustomer, suspense: inSuspense, unfunded };
}

async function markVoid(
  tx: Tx,
  tenantId: string,
  event: BookedEvent,
  params: { actor: Actor; reason: string; detail: Record<string, unknown> },
): Promise<void> {
  const { eventId, direction } = event;
  await tx.query(`UPDATE chain_events SET status = 'void' WHERE id = $1`, [event.row]);
  await compareAgain(tx, tenantId, event.ledger - 1, event.assetId);
  await capRequestedLedgers(tx, tenantId);
  const detail = {
    reason: params.reason,
    direction,
    amount: event.amount.toString(),
    tx_hash: event.txHash,
    customer_id: event.customerId,
    withdrawal_id: event.withdrawalId,
    ...params.detail,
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

/**
 * A payout that may yet be made has not failed to happen. The chain says so, not ingestion,
 * which may be waiting for this.
 */
async function assertOver(
  tx: Tx,
  tenantId: string,
  event: BookedEvent,
  signatureLedgers: number,
  payout?: { spent: boolean; ledger: number },
): Promise<void> {
  if (!payout) throw new LedgerError('invalid_request', 'whether it was made was not asked');
  if (payout.spent) return; // and cannot be again
  const { rows } = await tx.query<{ until: string }>(
    `SELECT GREATEST(COALESCE(max(a.expiration_ledger), 0), $3::bigint) AS until
       FROM withdrawal_attempts a WHERE a.tenant_id = $1 AND a.withdrawal_id = $2`,
    [tenantId, event.withdrawalId, event.ledger + signatureLedgers],
  );
  const until = Number(rows[0]!.until);
  if (payout.ledger < until) {
    throw new LedgerError(
      'invalid_request',
      `this payout can still be made until ledger ${until}, and the chain is at ${payout.ledger}`,
    );
  }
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
  await compareAgain(tx, tenantId, event.ledger - 1, event.assetId);
  await audit(tx, tenantId, {
    actor,
    action: 'event.reinstated',
    target: eventId,
    detail: { reason, direction },
  });
  return event;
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
    note: params.reason,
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
