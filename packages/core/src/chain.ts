import { endOfLedgerCursor, parseAddress, type TokenEvent } from '@muxledger/stellar';
import type { Asset } from './assets.js';
import { type Customer, findByMuxedId } from './customers.js';
import type { Queryable, Tx } from './db.js';
import { accountId, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { raiseAlert, type Tenant } from './tenants.js';
import { settleWithdrawal } from './withdrawals.js';

/** A token event that touched a pool, ready to be booked. */
export interface PoolEvent extends TokenEvent {
  id: string;
  ledger: number;
  txHash: string;
  opIndex: number;
  eventIndex: number;
  closedAt: Date;
  token: string;
  /**
   * Nonces that the pool's authorizations spent in the transaction. Required for events
   * that take money out of the pool.
   */
  spentNonces: bigint[] | null;
}

export type Booking = 'duplicate' | 'credited' | 'suspense' | 'ignored' | 'settled' | 'unexpected';

/**
 * Books one chain event. Runs in the transaction that also advances the cursor, and is
 * idempotent: an event that was booked before changes nothing.
 *
 * A transfer from the pool to itself (a payout to another customer's deposit address)
 * is both an outflow and an inflow, hence the list.
 */
export async function bookEvent(
  tx: Tx,
  tenant: Tenant,
  asset: Asset,
  event: PoolEvent,
): Promise<Booking[]> {
  const bookings: Booking[] = [];
  if (event.from === tenant.account) bookings.push(await bookOutflow(tx, tenant, asset, event));
  if (event.to === tenant.account) bookings.push(await bookInflow(tx, tenant, asset, event));
  return bookings;
}

// ---------------------------------------------------------------- in

type Attribution =
  | { customer: Customer; status: 'credited'; detail: null }
  | { customer: null; status: 'suspense' | 'ignored'; detail: string };

async function attribute(
  tx: Tx,
  tenant: Tenant,
  asset: Asset,
  event: PoolEvent,
): Promise<Attribution> {
  const none = (status: 'suspense' | 'ignored', detail: string): Attribution => ({
    customer: null,
    status,
    detail,
  });
  if (event.ledger <= asset.openingLedger) return none('ignored', 'before_opening');
  if (event.amount <= 0n) return none('ignored', 'zero_amount');
  // The money is in the pool either way, so it must be somewhere in the ledger too.
  if (!asset.enabled) return none('suspense', 'asset_disabled');
  if (event.hasUnusableMuxedId) return none('suspense', 'unusable_id');
  if (event.toMuxedId === null) return none('suspense', 'no_id');
  const customer = await findByMuxedId(tx, tenant.id, event.toMuxedId);
  if (!customer) return none('suspense', 'unknown_id');
  if (customer.status !== 'active') return none('suspense', 'customer_disabled');
  return { customer, status: 'credited', detail: null };
}

async function bookInflow(
  tx: Tx,
  tenant: Tenant,
  asset: Asset,
  event: PoolEvent,
): Promise<Booking> {
  const { customer, status, detail } = await attribute(tx, tenant, asset, event);
  const rowId = await record(tx, tenant, asset, event, 'in', {
    status,
    detail,
    customerId: customer?.id ?? null,
  });
  if (!rowId) return 'duplicate';
  if (status === 'ignored') return 'ignored';

  const scope = { tenantId: tenant.id, assetId: asset.id };
  await post(tx, {
    tenantId: tenant.id,
    reason: 'deposit',
    refType: 'chain_event',
    refId: rowId,
    ledgerSeq: event.ledger,
    legs: [
      { account: await accountId(tx, { ...scope, kind: 'world' }), amount: -event.amount },
      {
        account: await accountId(
          tx,
          customer
            ? { ...scope, kind: 'customer', customerId: customer.id }
            : { ...scope, kind: 'suspense' },
        ),
        amount: event.amount,
      },
    ],
  });

  const data = depositData(asset, event);
  if (customer) {
    await enqueue(tx, tenant.id, 'deposit.credited', {
      customer_id: customer.id,
      external_ref: customer.externalRef,
      ...data,
    });
  } else {
    await enqueue(tx, tenant.id, 'deposit.suspense', {
      suspense_id: rowId,
      reason: detail,
      ...data,
    });
  }
  return status;
}

export function depositData(
  asset: Pick<Asset, 'code' | 'contract'>,
  event: Pick<PoolEvent, 'amount' | 'txHash' | 'ledger' | 'from' | 'toMuxedId' | 'id'>,
): Record<string, unknown> {
  return {
    asset: asset.code,
    asset_contract: asset.contract,
    amount: event.amount.toString(),
    muxed_id: event.toMuxedId?.toString() ?? null,
    from: event.from,
    tx_hash: event.txHash,
    ledger: event.ledger,
    event_id: event.id,
  };
}

// ---------------------------------------------------------------- out

async function bookOutflow(
  tx: Tx,
  tenant: Tenant,
  asset: Asset,
  event: PoolEvent,
): Promise<Booking> {
  if (event.ledger <= asset.openingLedger || event.amount <= 0n) {
    const id = await record(tx, tenant, asset, event, 'out', {
      status: 'ignored',
      detail: event.amount <= 0n ? 'zero_amount' : 'before_opening',
    });
    return id ? 'ignored' : 'duplicate';
  }

  const match = await matchWithdrawal(tx, tenant, asset, event);
  const rowId = await record(tx, tenant, asset, event, 'out', {
    status: match ? 'settled' : 'unexpected',
    detail: match ? null : event.type,
    withdrawalId: match?.id ?? null,
    customerId: match?.customer_id ?? null,
  });
  if (!rowId) return 'duplicate';

  if (match) {
    await settleWithdrawal(tx, {
      id: match.id,
      txHash: event.txHash,
      ledgerSeq: event.ledger,
    });
    return 'settled';
  }

  // Money left the pool that MuxLedger did not send: a clawback, a burn, an admin
  // moving funds, or a stolen key. The ledger follows the chain either way; the
  // shortfall sits in suspense until a human decides who bears it.
  const scope = { tenantId: tenant.id, assetId: asset.id };
  await post(tx, {
    tenantId: tenant.id,
    reason: 'outflow',
    refType: 'chain_event',
    refId: rowId,
    ledgerSeq: event.ledger,
    note: event.type,
    legs: [
      { account: await accountId(tx, { ...scope, kind: 'suspense' }), amount: -event.amount },
      { account: await accountId(tx, { ...scope, kind: 'world' }), amount: event.amount },
    ],
  });
  const former = await formerWithdrawal(tx, tenant, event);
  await raiseAlert(tx, tenant.id, {
    type: 'outflow.unexpected',
    reason: `unexpected ${event.type} of ${event.amount} ${asset.code} in ${event.txHash}`,
    data: {
      withdrawal_id: former?.id ?? null,
      kind: event.type,
      asset: asset.code,
      asset_contract: asset.contract,
      amount: event.amount.toString(),
      to: event.to,
      tx_hash: event.txHash,
      ledger: event.ledger,
      event_id: event.id,
    },
  });
  return 'unexpected';
}

/**
 * Finds the withdrawal an outflow belongs to, by the nonce its transaction spent.
 *
 * Not by transaction hash: a signed authorization can be landed by anyone, in a
 * transaction whose hash we have never seen. And not by what the transaction carried:
 * authorizations that it did not use can name any nonce.
 */
async function matchWithdrawal(tx: Tx, tenant: Tenant, asset: Asset, event: PoolEvent) {
  if (event.spentNonces === null) {
    throw new Error(`missing nonces for outflow ${event.id}`);
  }
  if (event.type === 'clawback' || event.spentNonces.length === 0) return null;
  // Paying the issuer burns, and a burn event does not name the recipient.
  const base = event.type === 'burn' ? asset.issuer : event.to;
  const { rows } = await tx.query<{
    id: string;
    customer_id: string;
    destination: string;
  }>(
    `SELECT id, customer_id, destination FROM withdrawals
      WHERE tenant_id = $1 AND nonce = ANY($2::bigint[])
        AND asset_id = $3 AND amount = $4 AND destination_base = $5
        AND status IN ('pending','submitted')
      ORDER BY id FOR UPDATE`,
    [tenant.id, event.spentNonces.map(String), asset.id, event.amount.toString(), base],
  );
  return rows.find((w) => pays(event, w.destination)) ?? null;
}

/** A withdrawal that is over, but whose nonce this transaction spent. Worth telling a human. */
async function formerWithdrawal(tx: Tx, tenant: Tenant, event: PoolEvent) {
  const { rows } = await tx.query<{ id: string; status: string }>(
    'SELECT id, status FROM withdrawals WHERE tenant_id = $1 AND nonce = ANY($2::bigint[]) LIMIT 1',
    [tenant.id, (event.spentNonces ?? []).map(String)],
  );
  return rows[0];
}

/** Whether the event's ID is the one in the address that was to be paid. */
function pays(event: PoolEvent, destination: string): boolean {
  // A burn event carries no ID.
  if (event.type === 'burn') return true;
  return (
    !event.hasUnusableMuxedId && event.toMuxedId === (parseAddress(destination).muxedId ?? null)
  );
}

// ---------------------------------------------------------------- shared

async function record(
  tx: Tx,
  tenant: Tenant,
  asset: Asset,
  event: PoolEvent,
  direction: 'in' | 'out',
  result: {
    status: string;
    detail: string | null;
    customerId?: string | null;
    withdrawalId?: string | null;
  },
): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO chain_events
       (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index,
        token_c, asset_id, from_addr, to_addr, amount, to_muxed_id, closed_at, status, detail,
        customer_id, withdrawal_id, spent_nonces)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     ON CONFLICT (tenant_id, tx_hash, op_index, event_index, direction) DO NOTHING
     RETURNING id`,
    [
      tenant.id,
      event.id,
      direction,
      event.type,
      event.ledger,
      event.txHash,
      event.opIndex,
      event.eventIndex,
      event.token,
      asset.id,
      event.from,
      event.to,
      event.amount.toString(),
      event.toMuxedId?.toString() ?? null,
      event.closedAt,
      result.status,
      result.detail,
      result.customerId ?? null,
      result.withdrawalId ?? null,
      direction === 'out' ? (event.spentNonces ?? []).map(String) : null,
    ],
  );
  return rows[0]?.id ?? null;
}

// ---------------------------------------------------------------- cursor

export interface IngestCursor {
  cursor: string;
  ledgerSeq: number;
  latestLedger: number | null;
  /** When the latest ledger closed, according to the RPC. */
  latestClosedAt: Date | null;
  /** When the latest ledger was last seen to move, by our clock. */
  advancedAt: Date | null;
  polledAt: Date | null;
  error: string | null;
}

export async function getCursor(
  db: Queryable,
  tenantId: string,
  stream: 'main' | 'unlisted',
): Promise<IngestCursor> {
  const { rows } = await db.query<{
    cursor: string;
    ledger_seq: string;
    latest_ledger: string | null;
    latest_closed_at: Date | null;
    advanced_at: Date | null;
    polled_at: Date | null;
    error: string | null;
  }>(
    `SELECT cursor, ledger_seq, latest_ledger, latest_closed_at, advanced_at, polled_at, error
       FROM ingest_cursor WHERE tenant_id = $1 AND stream = $2`,
    [tenantId, stream],
  );
  const r = rows[0];
  if (!r) throw new Error(`no ${stream} cursor for tenant ${tenantId}`);
  return {
    cursor: r.cursor,
    ledgerSeq: Number(r.ledger_seq),
    latestLedger: r.latest_ledger === null ? null : Number(r.latest_ledger),
    latestClosedAt: r.latest_closed_at,
    advancedAt: r.advanced_at,
    polledAt: r.polled_at,
    error: r.error,
  };
}

/**
 * Advances the cursor if nobody else moved it meanwhile. Moving it backwards (to pick
 * up a newly listed asset) must win over a page that was read before.
 */
export async function advanceCursor(
  tx: Tx,
  params: {
    tenantId: string;
    stream: 'main' | 'unlisted';
    from: string;
    to: string;
    ledgerSeq: number;
    latestLedger: number;
    latestClosedAt?: Date | null;
  },
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE ingest_cursor
        SET cursor = $4, ledger_seq = $5, polled_at = now(), error = NULL,
            advanced_at = CASE WHEN latest_ledger IS DISTINCT FROM $6 THEN now()
                               ELSE advanced_at END,
            latest_ledger = $6, latest_closed_at = $7
      WHERE tenant_id = $1 AND stream = $2 AND cursor = $3`,
    [
      params.tenantId,
      params.stream,
      params.from,
      params.to,
      params.ledgerSeq,
      params.latestLedger,
      params.latestClosedAt ?? null,
    ],
  );
  return rowCount === 1;
}

/** No Stellar network closes ledgers faster than this, by far. */
const MAX_LEDGERS_PER_SECOND = 3;
const LEDGER_SLACK = 20;

/**
 * Refuses progress that cannot be. An RPC that serves another network, or that makes things
 * up, would otherwise move ingestion past ledgers that have not closed yet, and what
 * happens in them would never be read.
 */
export async function assertPlausible(
  db: Queryable,
  tenantId: string,
  batch: { ledger: number; latestLedger: number },
): Promise<void> {
  if (batch.ledger > batch.latestLedger) {
    throw new Error(`the RPC is at ledger ${batch.latestLedger}, and served ${batch.ledger}`);
  }
  const { rows } = await db.query<{ most: string | null }>(
    `SELECT floor(latest_ledger + $2 * EXTRACT(EPOCH FROM now() - advanced_at) + $3) AS most
       FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main'`,
    [tenantId, MAX_LEDGERS_PER_SECOND, LEDGER_SLACK],
  );
  const most = rows[0]?.most;
  if (most && batch.latestLedger > Number(most)) {
    throw new Error(
      `the RPC claims to be at ledger ${batch.latestLedger}, which cannot have closed yet`,
    );
  }
}

/**
 * Moves ingestion back, so that it reads ledgers again. Events that were booked before are
 * recognised as duplicates; events that were missed are booked.
 */
export async function rewindCursor(tx: Tx, tenantId: string, toLedger: number): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE ingest_cursor SET cursor = $2, ledger_seq = $3
      WHERE tenant_id = $1 AND stream = 'main' AND ledger_seq > $3`,
    [tenantId, endOfLedgerCursor(toLedger), toLedger],
  );
  return rowCount === 1;
}

export async function recordIngestError(
  db: Queryable,
  tenantId: string,
  stream: 'main' | 'unlisted',
  error: string,
): Promise<void> {
  await db.query('UPDATE ingest_cursor SET error = $3 WHERE tenant_id = $1 AND stream = $2', [
    tenantId,
    stream,
    error.slice(0, 500),
  ]);
}

export interface UnexpectedOutflow {
  eventId: string;
  kind: string;
  asset: string;
  amount: bigint;
  to: string | null;
  txHash: string;
  ledger: number;
  closedAt: Date;
}

/** Money that left the pool without being a payout of ours, newest first. */
export async function listUnexpectedOutflows(
  db: Queryable,
  tenantId: string,
  params: { limit: number },
): Promise<UnexpectedOutflow[]> {
  const { rows } = await db.query<{
    event_id: string;
    event_type: string;
    code: string;
    amount: string;
    to_addr: string | null;
    tx_hash: string;
    ledger_seq: string;
    closed_at: Date;
  }>(
    `SELECT e.event_id, e.event_type, s.code, e.amount, e.to_addr, e.tx_hash, e.ledger_seq,
            e.closed_at
       FROM chain_events e JOIN assets s ON s.id = e.asset_id
      WHERE e.tenant_id = $1 AND e.status = 'unexpected'
      ORDER BY e.id DESC LIMIT $2`,
    [tenantId, params.limit],
  );
  return rows.map((r) => ({
    eventId: r.event_id,
    kind: r.event_type,
    asset: r.code,
    amount: BigInt(r.amount),
    to: r.to_addr,
    txHash: r.tx_hash,
    ledger: Number(r.ledger_seq),
    closedAt: r.closed_at,
  }));
}

// ---------------------------------------------------------------- unlisted tokens

/** Counts an incoming event of a token that is not allow-listed. */
export async function countUnlisted(tx: Tx, tenantId: string, event: PoolEvent): Promise<void> {
  // i128 fits NUMERIC(39,0), but nothing about an unlisted token's event is trusted.
  const amount = event.amount >= 0n ? event.amount.toString() : null;
  await tx.query(
    `INSERT INTO unlisted_tokens
       (tenant_id, token_c, asset, events, first_ledger, last_ledger, last_event_id, last_tx_hash,
        last_from, last_amount, last_muxed_id)
     VALUES ($1, $2, $3, 1, $4, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tenant_id, token_c) DO UPDATE SET
       events = unlisted_tokens.events + 1, last_ledger = EXCLUDED.last_ledger,
       last_event_id = EXCLUDED.last_event_id, last_tx_hash = EXCLUDED.last_tx_hash,
       last_from = EXCLUDED.last_from, last_amount = EXCLUDED.last_amount,
       last_muxed_id = EXCLUDED.last_muxed_id, seen_at = now()
     WHERE unlisted_tokens.last_event_id < EXCLUDED.last_event_id`,
    [
      tenantId,
      event.token,
      // Anybody can claim anything, also what Postgres cannot store.
      event.asset?.replaceAll('\0', '').toWellFormed().slice(0, 80).toWellFormed() ?? null,
      event.ledger,
      event.id,
      event.txHash,
      event.from,
      amount,
      event.toMuxedId?.toString() ?? null,
    ],
  );
}

export interface UnlistedToken {
  token: string;
  asset: string | null;
  events: number;
  firstLedger: number;
  lastLedger: number;
  lastTxHash: string;
  lastFrom: string | null;
  lastAmount: bigint | null;
  seenAt: Date;
}

export async function listUnlisted(
  db: Queryable,
  tenantId: string,
  limit: number,
): Promise<UnlistedToken[]> {
  const { rows } = await db.query<{
    token_c: string;
    asset: string | null;
    events: string;
    first_ledger: string;
    last_ledger: string;
    last_tx_hash: string;
    last_from: string | null;
    last_amount: string | null;
    seen_at: Date;
  }>(
    `SELECT token_c, asset, events, first_ledger, last_ledger, last_tx_hash, last_from,
            last_amount, seen_at
       FROM unlisted_tokens WHERE tenant_id = $1 ORDER BY seen_at DESC LIMIT $2`,
    [tenantId, limit],
  );
  return rows.map((r) => ({
    token: r.token_c,
    asset: r.asset,
    events: Number(r.events),
    firstLedger: Number(r.first_ledger),
    lastLedger: Number(r.last_ledger),
    lastTxHash: r.last_tx_hash,
    lastFrom: r.last_from,
    lastAmount: r.last_amount === null ? null : BigInt(r.last_amount),
    seenAt: r.seen_at,
  }));
}
