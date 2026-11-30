import { endOfLedgerCursor, type TokenEvent } from '@muxledger/stellar';
import type { Asset } from './assets.js';
import { type Customer, findByMuxedIds } from './customers.js';
import type { Queryable, Tx } from './db.js';
import { compareAgain } from './event-audit.js';
import { accountId, customerAccounts, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { repay } from './repayments.js';
import { raiseAlert, type Tenant } from './tenants.js';
import { cut } from './text.js';
import { addressOf, settleWithdrawal } from './withdrawals.js';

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
  prepared?: Prepared,
): Promise<Booking[]> {
  const all =
    prepared ?? (await prepareBooking(tx, tenant, new Map([[event.token, asset]]), [event]));
  const bookings: Booking[] = [];
  if (event.from === tenant.account) {
    bookings.push(await bookOutflow(tx, tenant, asset, event, all));
  }
  if (event.to === tenant.account) bookings.push(await bookInflow(tx, tenant, asset, event, all));
  return bookings;
}

/** What booking a batch needs to know, looked up at once and locked. */
export interface Prepared {
  /** By deposit ID. */
  customers: ReadonlyMap<string, Customer>;
  /** By asset and `world`, `suspense`, or the ID of a customer. */
  accounts: ReadonlyMap<string, string>;
}

const accountKey = (assetId: string, owner: string) => `${assetId}/${owner}`;

/**
 * Looks up what booking these events will need, and takes the locks, in the order in which
 * everybody takes them: withdrawals, then ledger accounts, each in order of their IDs.
 * Transfers and payouts touch the same accounts, and whoever took them in the order of
 * events would sooner or later wait for somebody who waits for them.
 */
export async function prepareBooking(
  tx: Tx,
  tenant: Tenant,
  assets: ReadonlyMap<string, Asset>,
  events: PoolEvent[],
): Promise<Prepared> {
  const nonces = events.flatMap((e) => (e.from === tenant.account ? (e.spentNonces ?? []) : []));
  const { rows: withdrawals } = await tx.query<{ account_id: string }>(
    `SELECT account_id FROM withdrawals
      WHERE tenant_id = $1 AND nonce = ANY($2::bigint[]) AND status IN ('pending','submitted')
      ORDER BY id FOR NO KEY UPDATE`,
    [tenant.id, nonces.map(String)],
  );
  const inflows = events.filter((e) => e.to === tenant.account && e.toMuxedId !== null);
  const customers = await findByMuxedIds(
    tx,
    tenant.id,
    inflows.map((e) => e.toMuxedId!),
  );

  const accounts = new Map<string, string>();
  for (const assetId of new Set(events.map((e) => assets.get(e.token)!.id))) {
    const scope = { tenantId: tenant.id, assetId };
    for (const kind of ['world', 'suspense'] as const) {
      accounts.set(accountKey(assetId, kind), await accountId(tx, { ...scope, kind }));
    }
    const owners = inflows
      .filter((e) => assets.get(e.token)!.id === assetId)
      .flatMap((e) => customers.get(e.toMuxedId!.toString())?.id ?? []);
    const found = await customerAccounts(tx, tenant.id, assetId, [...new Set(owners)]);
    for (const [customer, account] of found) accounts.set(accountKey(assetId, customer), account);
  }
  await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [
    [...new Set([...withdrawals.map((w) => w.account_id), ...accounts.values()])],
  ]);
  return { customers, accounts };
}

// ---------------------------------------------------------------- in

type Attribution =
  | { customer: Customer; status: 'credited'; detail: null }
  | { customer: null; status: 'suspense' | 'ignored'; detail: string };

function attribute(asset: Asset, event: PoolEvent, prepared: Prepared): Attribution {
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
  const customer = prepared.customers.get(event.toMuxedId.toString());
  if (!customer) return none('suspense', 'unknown_id');
  if (customer.status !== 'active') return none('suspense', 'customer_disabled');
  return { customer, status: 'credited', detail: null };
}

async function bookInflow(
  tx: Tx,
  tenant: Tenant,
  asset: Asset,
  event: PoolEvent,
  prepared: Prepared,
): Promise<Booking> {
  const { customer, status, detail } = attribute(asset, event, prepared);
  const recorded = await record(tx, tenant, asset, event, 'in', {
    status,
    detail,
    customerId: customer?.id ?? null,
  });
  if (!recorded) return 'duplicate';
  if (status === 'ignored') return 'ignored';
  const { row: rowId, undone, subject } = recorded;

  const account = (owner: string) => prepared.accounts.get(accountKey(asset.id, owner))!;
  await post(tx, {
    tenantId: tenant.id,
    reason: 'deposit',
    refType: 'chain_event',
    refId: rowId,
    ledgerSeq: event.ledger,
    legs: [
      { account: account('world'), amount: -event.amount },
      { account: account(customer?.id ?? 'suspense'), amount: event.amount },
    ],
  });
  if (customer && undone > 0) {
    // They may have spent it when it was booked before.
    await repay(tx, {
      tenantId: tenant.id,
      assetId: asset.id,
      customerId: customer.id,
      account: account(customer.id),
      suspense: account('suspense'),
      most: event.amount,
      eventId: event.id,
    });
  }

  const data = depositData(asset, event);
  if (customer) {
    await enqueue(
      tx,
      tenant.id,
      'deposit.credited',
      { customer_id: customer.id, external_ref: customer.externalRef, ...data },
      subject,
    );
  } else {
    await enqueue(
      tx,
      tenant.id,
      'deposit.suspense',
      { suspense_id: event.id, reason: detail, ...data },
      subject,
    );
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
  prepared: Prepared,
): Promise<Booking> {
  if (event.ledger <= asset.openingLedger || event.amount <= 0n) {
    const recorded = await record(tx, tenant, asset, event, 'out', {
      status: 'ignored',
      detail: event.amount <= 0n ? 'zero_amount' : 'before_opening',
    });
    return recorded ? 'ignored' : 'duplicate';
  }

  const match = await matchWithdrawal(tx, tenant, asset, event);
  const recorded = await record(tx, tenant, asset, event, 'out', {
    status: match ? 'settled' : 'unexpected',
    detail: match ? null : event.type,
    withdrawalId: match?.id ?? null,
    customerId: match?.customer_id ?? null,
  });
  if (!recorded) return 'duplicate';
  const { row: rowId, subject } = recorded;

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
  const account = (owner: string) => prepared.accounts.get(accountKey(asset.id, owner))!;
  await post(tx, {
    tenantId: tenant.id,
    reason: 'outflow',
    refType: 'chain_event',
    refId: rowId,
    ledgerSeq: event.ledger,
    note: event.type,
    legs: [
      { account: account('suspense'), amount: -event.amount },
      { account: account('world'), amount: event.amount },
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
    subject,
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
  if (event.type === 'burn') return addressOf(destination) !== null;
  const address = addressOf(destination);
  return (
    address !== null && !event.hasUnusableMuxedId && event.toMuxedId === (address.muxedId ?? null)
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
): Promise<{ row: string; undone: number; subject: string } | null> {
  // In order, so that two lists of the same nonces are the same list.
  const spent = direction === 'out' ? nonceList(event.spentNonces ?? []) : null;
  const { rows } = await tx.query<{ id: string; undone: string }>(
    `INSERT INTO chain_events
       (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index,
        token_c, asset_id, from_addr, to_addr, amount, to_muxed_id, closed_at, status, detail,
        customer_id, withdrawal_id, spent_nonces)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::bigint[]
      -- What was found never to have happened does not happen when it is told again.
      WHERE NOT EXISTS (
        SELECT 1 FROM chain_events v
         WHERE v.tenant_id = $1 AND v.event_id = $2 AND v.direction = $3 AND v.status = 'void'
           AND NOT v.void_lifted AND v.event_type = $4 AND v.tx_hash = $6 AND v.token_c = $9
           AND v.from_addr IS NOT DISTINCT FROM $11 AND v.to_addr IS NOT DISTINCT FROM $12
           AND v.amount = $13 AND v.to_muxed_id IS NOT DISTINCT FROM $14
           AND (v.spent_nonces IS NOT DISTINCT FROM $20::bigint[]
                OR (v.spent_nonces @> $20::bigint[] AND v.spent_nonces <@ $20::bigint[])))
     ON CONFLICT DO NOTHING
     RETURNING id, (SELECT count(*) FROM chain_events v
                     WHERE v.tenant_id = $1 AND v.event_id = $2 AND v.direction = $3
                       AND v.status = 'void') AS undone`,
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
      spent,
    ],
  );
  if (!rows[0]) {
    await assertSame(tx, tenant, event, direction, spent);
    return null;
  }
  const { id, undone } = rows[0];
  return { row: id, undone: Number(undone), subject: newsOf(event.id, Number(undone)) };
}

const nonceList = (nonces: bigint[]): string[] => [...new Set(nonces.map(String))].sort();

/** What a webhook about an event is about. What is booked after it was undone is news. */
export const newsOf = (eventId: string, undone: number): string =>
  undone === 0 ? eventId : `${eventId}/${undone}`;

/** An event that is read again is the one that was booked, or somebody is wrong about it. */
async function assertSame(
  tx: Tx,
  tenant: Tenant,
  event: PoolEvent,
  direction: 'in' | 'out',
  spent: string[] | null,
): Promise<void> {
  const { rows } = await tx.query<{ event_id: string; undone: boolean; same: boolean }>(
    `SELECT event_id, status = 'void' AS undone,
            (event_id = $2 AND event_type = $12 AND tx_hash = $4 AND op_index = $5
             AND event_index = $6 AND token_c = $7 AND amount = $8
             AND from_addr IS NOT DISTINCT FROM $9 AND to_addr IS NOT DISTINCT FROM $10
             AND to_muxed_id IS NOT DISTINCT FROM $11
             AND (spent_nonces IS NULL OR $13::bigint[] IS NULL
                  OR (spent_nonces @> $13::bigint[] AND spent_nonces <@ $13::bigint[]))) AS same
       FROM chain_events
      WHERE tenant_id = $1 AND direction = $3
        AND (event_id = $2 OR (tx_hash = $4 AND op_index = $5 AND event_index = $6
                               AND status <> 'void'))`,
    [
      tenant.id,
      event.id,
      direction,
      event.txHash,
      event.opIndex,
      event.eventIndex,
      event.token,
      event.amount.toString(),
      event.from,
      event.to,
      event.toMuxedId?.toString() ?? null,
      event.type,
      spent,
    ],
  );
  if (rows.some((r) => r.same)) return;
  const other = rows.find((r) => !r.undone && r.event_id !== event.id);
  // Named, because whoever undoes it has to say which one.
  throw new Error(
    other
      ? `event ${event.id} is not what it was when it was booked, as ${other.event_id}`
      : `event ${event.id} is not what it was when it was booked`,
  );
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

/** No Stellar network closes ledgers faster than this, by far. */
const MAX_LEDGERS_PER_SECOND = 3;
const LEDGER_SLACK = 20;
/** The most that can have closed since the tip last moved. (Clocks can be set back.) */
const PASSED = `${MAX_LEDGERS_PER_SECOND} * GREATEST(0, EXTRACT(EPOCH FROM now() - advanced_at))`;

/** Ledgers that ingestion is behind when something is out of the ordinary. */
export const FAR_BEHIND = 20;

/** Ledgers that two healthy RPCs can be apart. */
export const MAX_APART = 60;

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
            behind_ledger = CASE WHEN $6 - ledger_seq > ${FAR_BEHIND}
                                 THEN GREATEST(behind_ledger, $6) ELSE behind_ledger END,
            -- A source that is behind does not turn the clock back.
            advanced_at = CASE WHEN latest_ledger IS NULL OR latest_ledger < $6 THEN now()
                               ELSE advanced_at END,
            latest_closed_at = CASE WHEN latest_ledger IS NULL OR latest_ledger <= $6 THEN $7
                                    ELSE latest_closed_at END,
            -- What was not used of the time that passed, up to a little.
            slack = CASE WHEN latest_ledger < $6
                         THEN LEAST(${LEDGER_SLACK}, slack + ${PASSED} - ($6 - latest_ledger))
                         ELSE slack END,
            latest_ledger = GREATEST(latest_ledger, $6)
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
    `SELECT floor(latest_ledger + ${PASSED} + slack) AS most
       FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main'`,
    [tenantId],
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
 * recognised as duplicates; events that were missed are booked. Afterwards the events of
 * these ledgers are compared with the chain again, and what was found about them before, good
 * or bad, does not count any more.
 *
 * @param tip where the chain is, if it has to be said again: an RPC may have claimed too much.
 * Payouts that were requested meanwhile do not wait for ledgers that nobody knows.
 */
export async function rewindCursor(
  tx: Tx,
  tenantId: string,
  toLedger: number,
  tip?: number,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE ingest_cursor
        SET cursor = $2, ledger_seq = $3,
            latest_ledger = COALESCE($4, latest_ledger),
            advanced_at = CASE WHEN $4 IS NULL THEN advanced_at ELSE now() END,
            slack = CASE WHEN $4 IS NULL THEN slack ELSE ${LEDGER_SLACK} END,
            -- (LEAST passes over what is NULL.)
            behind_ledger = CASE WHEN behind_ledger > $4 THEN $4 ELSE behind_ledger END
      WHERE tenant_id = $1 AND stream = 'main' AND ledger_seq >= $3`,
    [tenantId, endOfLedgerCursor(toLedger), toLedger, tip ?? null],
  );
  if (!rowCount) return false;
  // What is not listed is counted, so it is not read twice. But it may have gone too far as well.
  await tx.query(
    `UPDATE ingest_cursor SET cursor = $2, ledger_seq = $3, latest_ledger = $3, behind_ledger = NULL
      WHERE tenant_id = $1 AND stream = 'unlisted' AND ledger_seq > $3`,
    [tenantId, endOfLedgerCursor(tip ?? 0), tip ?? null],
  );
  await compareAgain(tx, tenantId, toLedger);
  await tx.query(
    `UPDATE books_proofs SET ledger_seq = LEAST(ledger_seq, $2),
                             refuted_ledger = LEAST(refuted_ledger, $2)
      WHERE tenant_id = $1 AND (ledger_seq > $2 OR refuted_ledger > $2)`,
    [tenantId, toLedger],
  );
  await capRequestedLedgers(tx, tenantId);
  return true;
}

/**
 * Open payouts wait for a proof at the ledger at which ingestion was, or the books were. If an
 * RPC had claimed ledgers to come, and has been put right, they do not wait for those.
 */
export async function capRequestedLedgers(tx: Tx, tenantId: string): Promise<void> {
  // The database says how long they have to wait.
  await tx.query(
    `UPDATE withdrawals w SET requested_ledger = 0
       FROM (SELECT a.id, GREATEST(c.latest_ledger, a.opening_ledger, last_movement(a.id)) AS ledger
               FROM assets a
               JOIN ingest_cursor c ON c.tenant_id = a.tenant_id AND c.stream = 'main'
              WHERE a.tenant_id = $1) m
      WHERE w.tenant_id = $1 AND w.asset_id = m.id AND w.status IN ('pending','submitted')
        AND w.requested_ledger > m.ledger`,
    [tenantId],
  );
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
    cut(error),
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

/** Ignored events kept per token, and altogether. */
const KEEP_PER_TOKEN = 20;
const KEEP = 1_000;

/**
 * Records incoming events of tokens that are not allow-listed: counts per token, and the
 * latest ones as they are, for whoever has to find out what a customer sent.
 */
export async function recordIgnored(tx: Tx, tenantId: string, events: PoolEvent[]): Promise<void> {
  for (const event of events) await countUnlisted(tx, tenantId, event);
  if (events.length === 0) return;
  // Of a flood, only the last would survive anyway.
  for (const event of events.slice(-KEEP_PER_TOKEN * 10)) {
    await tx.query(
      `INSERT INTO ignored_events
         (tenant_id, event_id, token_c, asset, ledger_seq, tx_hash, from_addr, amount,
          to_muxed_id, closed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
      [
        tenantId,
        event.id,
        event.token,
        claimed(event.asset),
        event.ledger,
        event.txHash,
        event.from,
        event.amount >= 0n ? event.amount.toString() : null,
        event.toMuxedId?.toString() ?? null,
        event.closedAt,
      ],
    );
  }
  await tx.query(
    `DELETE FROM ignored_events e USING (
       SELECT event_id,
              row_number() OVER (PARTITION BY token_c ORDER BY event_id DESC) AS of_token,
              row_number() OVER (ORDER BY event_id DESC) AS of_all
         FROM ignored_events WHERE tenant_id = $1
     ) r
      WHERE e.tenant_id = $1 AND e.event_id = r.event_id AND (r.of_token > $2 OR r.of_all > $3)`,
    [tenantId, KEEP_PER_TOKEN, KEEP],
  );
}

/** What an event says about itself. Anybody can claim anything, also what Postgres cannot store. */
function claimed(asset: string | null): string | null {
  return asset?.replaceAll('\0', '').toWellFormed().slice(0, 80).toWellFormed() ?? null;
}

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
       events = LEAST(unlisted_tokens.events, 9000000000000000000) + 1,
       last_ledger = EXCLUDED.last_ledger,
       last_event_id = EXCLUDED.last_event_id, last_tx_hash = EXCLUDED.last_tx_hash,
       last_from = EXCLUDED.last_from, last_amount = EXCLUDED.last_amount,
       last_muxed_id = EXCLUDED.last_muxed_id, seen_at = now()
     WHERE unlisted_tokens.last_event_id < EXCLUDED.last_event_id`,
    [
      tenantId,
      event.token,
      claimed(event.asset),
      event.ledger,
      event.id,
      event.txHash,
      event.from,
      amount,
      event.toMuxedId?.toString() ?? null,
    ],
  );
}

export interface IgnoredEvent {
  eventId: string;
  token: string;
  asset: string | null;
  ledger: number;
  txHash: string;
  from: string | null;
  amount: bigint | null;
  muxedId: bigint | null;
  closedAt: Date;
}

/** The latest ignored events, newest first. */
export async function listIgnored(
  db: Queryable,
  tenantId: string,
  params: { limit: number; txHash?: string; token?: string },
): Promise<IgnoredEvent[]> {
  const { rows } = await db.query<{
    event_id: string;
    token_c: string;
    asset: string | null;
    ledger_seq: string;
    tx_hash: string;
    from_addr: string | null;
    amount: string | null;
    to_muxed_id: string | null;
    closed_at: Date;
  }>(
    `SELECT event_id, token_c, asset, ledger_seq, tx_hash, from_addr, amount, to_muxed_id, closed_at
       FROM ignored_events
      WHERE tenant_id = $1 AND ($2::text IS NULL OR tx_hash = $2)
        AND ($3::text IS NULL OR token_c = $3)
      ORDER BY event_id DESC LIMIT $4`,
    [tenantId, params.txHash ?? null, params.token ?? null, params.limit],
  );
  return rows.map((r) => ({
    eventId: r.event_id,
    token: r.token_c,
    asset: r.asset,
    ledger: Number(r.ledger_seq),
    txHash: r.tx_hash,
    from: r.from_addr,
    amount: r.amount === null ? null : BigInt(r.amount),
    muxedId: r.to_muxed_id === null ? null : BigInt(r.to_muxed_id),
    closedAt: r.closed_at,
  }));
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
