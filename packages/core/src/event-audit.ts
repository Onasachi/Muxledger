import { startOfLedger, type TokenEvent } from '@muxledger/stellar';
import type { Asset } from './assets.js';
import { type Actor, audit } from './audit.js';
import type { Database, Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';

/** What an event is to the books: a movement of the pool's balance. */
export interface Movement {
  eventId: string;
  ledger: number;
  txHash: string;
  direction: 'in' | 'out';
  type: string;
  from: string | null;
  to: string | null;
  amount: bigint;
  muxedId: bigint | null;
  /** What its transaction spent, if it took something out and that is known. */
  spentNonces: bigint[] | null;
}

/** An event that only one side knows. One that they disagree about is there twice. */
export interface EventDifference {
  what: 'not_on_chain' | 'not_in_books';
  event_id: string;
  ledger: number;
  tx_hash: string;
  direction: 'in' | 'out';
  type: string;
  from: string | null;
  to: string | null;
  amount: string;
  muxed_id: string | null;
  spent_nonces: string[] | null;
}

/** A transfer from the pool to itself is two. */
export function movements(
  account: string,
  event: {
    id: string;
    ledger: number;
    txHash: string;
    spentNonces: bigint[] | null;
  } & Pick<TokenEvent, 'type' | 'from' | 'to' | 'amount' | 'toMuxedId'>,
): Movement[] {
  const movement = (direction: 'in' | 'out'): Movement => ({
    eventId: event.id,
    ledger: event.ledger,
    txHash: event.txHash,
    direction,
    type: event.type,
    from: event.from,
    to: event.to,
    amount: event.amount,
    muxedId: event.toMuxedId,
    spentNonces: direction === 'out' ? event.spentNonces : null,
  });
  return [
    ...(event.from === account ? [movement('out')] : []),
    ...(event.to === account ? [movement('in')] : []),
  ];
}

/** Events that are booked and did not happen, of which so many are looked at. */
const BEYOND = 1_000;
/** Of what it spent, so much is shown. */
const NONCES_SHOWN = 20;

/** Every event up to this ledger was found to be the one on the chain. */
export async function comparedThrough(db: Queryable, asset: Asset): Promise<number> {
  const { rows } = await db.query<{ ledger_seq: string }>(
    'SELECT ledger_seq FROM event_audits WHERE tenant_id = $1 AND asset_id = $2',
    [asset.tenantId, asset.id],
  );
  return Number(rows[0]!.ledger_seq);
}

/**
 * Compares the events that were booked with those that somebody else has seen, after `from`
 * and up to `through`. If they are the same, the next comparison starts after them.
 *
 * Totals say less: they stay the same if a deposit is credited to the wrong customer, or if
 * two events are made up that cancel out.
 *
 * @returns the differences; or `moved` if another comparison was faster, and `behind` if
 * ingestion has not got that far
 */
export async function compareEvents(
  db: Database,
  asset: Asset,
  seen: { from: number; through: number; movements: Movement[] },
): Promise<EventDifference[] | 'moved' | 'behind'> {
  return db.tx(async (tx) => {
    // Waits for whoever is booking events, and they wait for this: see chain_event_booked().
    const { rows: position } = await tx.query<{ ledger_seq: string }>(
      'SELECT ledger_seq FROM event_audits WHERE tenant_id = $1 AND asset_id = $2 FOR UPDATE',
      [asset.tenantId, asset.id],
    );
    if (Number(position[0]!.ledger_seq) !== seen.from) return 'moved';
    const { rowCount: reached } = await tx.query(
      `SELECT 1 FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main' AND ledger_seq >= $2`,
      [asset.tenantId, seen.through],
    );
    if (!reached) return 'behind';
    // What is booked beyond what happened is not read to its end. Enough of it is.
    const most = seen.movements.length + BEYOND;
    const { rows } = await tx.query<BookedRow>(
      `SELECT ${BOOKED} FROM chain_events
        WHERE tenant_id = $1 AND asset_id = $2 AND status <> 'void'
          AND event_id >= $3 AND event_id < $4 AND ledger_seq > $5 AND ledger_seq <= $6
        ORDER BY event_id LIMIT $7`,
      [
        ...[asset.tenantId, asset.id, startOfLedger(seen.from + 1)],
        ...[startOfLedger(seen.through + 1), seen.from, seen.through, most + 1],
      ],
    );
    const all = differ(rows.map(fromBooked), seen.movements);
    const differences =
      rows.length > most ? all.filter(({ what }) => what === 'not_on_chain') : all;
    if (differences.length === 0) {
      await tx.query(
        `UPDATE event_audits SET ledger_seq = $3, compared_at = now()
          WHERE tenant_id = $1 AND asset_id = $2`,
        [asset.tenantId, asset.id, seen.through],
      );
    }
    return differences;
  });
}

/**
 * Events that are booked in ledgers which ingestion has not read. Comparing ledger by ledger
 * would find them when those have come.
 */
export async function eventsToCome(
  db: Queryable,
  asset: Asset,
  afterLedger: number,
): Promise<EventDifference[]> {
  const { rows } = await db.query<BookedRow>(
    `SELECT ${BOOKED} FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND status <> 'void' AND event_id >= $3
        -- (What comes next may have been read in part.)
        AND ledger_seq > 1 + (SELECT c.ledger_seq FROM ingest_cursor c
                               WHERE c.tenant_id = $1 AND c.stream = 'main')
      ORDER BY event_id LIMIT 100`,
    [asset.tenantId, asset.id, startOfLedger(afterLedger + 1)],
  );
  return rows.map(fromBooked).map(difference('not_on_chain'));
}

interface BookedRow {
  event_id: string;
  ledger_seq: string;
  tx_hash: string;
  direction: 'in' | 'out';
  event_type: string;
  from_addr: string | null;
  to_addr: string | null;
  amount: string;
  to_muxed_id: string | null;
  spent_nonces: string[] | null;
}

const BOOKED =
  'event_id, ledger_seq, tx_hash, direction, event_type, from_addr, to_addr, amount, ' +
  'to_muxed_id, spent_nonces';

const fromBooked = (r: BookedRow): Movement => ({
  eventId: r.event_id,
  ledger: Number(r.ledger_seq),
  txHash: r.tx_hash,
  direction: r.direction,
  type: r.event_type,
  from: r.from_addr,
  to: r.to_addr,
  amount: BigInt(r.amount),
  muxedId: r.to_muxed_id === null ? null : BigInt(r.to_muxed_id),
  spentNonces: r.spent_nonces?.map(BigInt) ?? null,
});

const difference = (what: EventDifference['what']) => (m: Movement) => ({
  what,
  event_id: m.eventId,
  ledger: m.ledger,
  tx_hash: m.txHash,
  direction: m.direction,
  type: m.type,
  from: m.from,
  to: m.to,
  amount: m.amount.toString(),
  muxed_id: m.muxedId?.toString() ?? null,
  spent_nonces: m.spentNonces?.slice(0, NONCES_SHOWN).map(String) ?? null,
});

/**
 * By what they are, not by their IDs: how events are numbered is up to whoever serves them. (But
 * of two that are the same otherwise, the one with the right ID is the right one.)
 */
function differ(booked: Movement[], seen: Movement[]): EventDifference[] {
  const key = (m: Movement) =>
    [m.ledger, m.txHash, m.direction, m.type, m.from, m.to, m.amount, m.muxedId].join('|');
  const spent = (m: Movement) => m.spentNonces && [...new Set(m.spentNonces)].sort().join();
  const unmatched = new Map<string, Movement[]>();
  for (const m of booked) unmatched.set(key(m), [...(unmatched.get(key(m)) ?? []), m]);
  /** Takes the first that it can be, if there is one. */
  const match = (m: Movement, sameId: boolean): boolean => {
    const candidates = unmatched.get(key(m)) ?? [];
    const at = candidates.findIndex(
      (c) =>
        (!sameId || c.eventId === m.eventId) &&
        // (Not known of what was booked long ago.)
        (c.spentNonces === null || m.spentNonces === null || spent(c) === spent(m)),
    );
    if (at >= 0) candidates.splice(at, 1);
    return at >= 0;
  };
  const missing = seen.filter((m) => !match(m, true)).filter((m) => !match(m, false));
  return [
    ...[...unmatched.values()].flat().map(difference('not_on_chain')),
    ...missing.map(difference('not_in_books')),
  ].sort((a, b) => (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0));
}

/** Has the events after a ledger compared with the chain again. Nothing is paid until then. */
export async function compareAgain(
  tx: Tx,
  tenantId: string,
  afterLedger: number,
  assetId?: string,
): Promise<void> {
  await tx.query(
    `UPDATE event_audits e SET ledger_seq = GREATEST($2::bigint, a.opening_ledger)
       FROM assets a
      WHERE a.id = e.asset_id AND a.tenant_id = e.tenant_id AND e.tenant_id = $1
        AND ($3::uuid IS NULL OR e.asset_id = $3)
        AND e.ledger_seq > GREATEST($2::bigint, a.opening_ledger)`,
    [tenantId, afterLedger, assetId ?? null],
  );
}

/** A human's word that events were booked as they happened, where no RPC is left to say so. */
export async function acceptEvents(
  tx: Tx,
  asset: Asset,
  params: { through: number; reason: string; actor: Actor },
): Promise<{ from: number }> {
  const { rows } = await tx.query<{ ledger_seq: string; reached: string }>(
    `SELECT e.ledger_seq, c.ledger_seq AS reached FROM event_audits e
       JOIN ingest_cursor c ON c.tenant_id = e.tenant_id AND c.stream = 'main'
      WHERE e.tenant_id = $1 AND e.asset_id = $2 FOR UPDATE OF e`,
    [asset.tenantId, asset.id],
  );
  const from = Number(rows[0]!.ledger_seq);
  if (params.through <= from || params.through > Number(rows[0]!.reached)) {
    throw new LedgerError(
      'invalid_request',
      `events are compared through ledger ${from}, and booked through ${rows[0]!.reached}`,
    );
  }
  await tx.query('UPDATE event_audits SET ledger_seq = $3 WHERE tenant_id = $1 AND asset_id = $2', [
    asset.tenantId,
    asset.id,
    params.through,
  ]);
  await audit(tx, asset.tenantId, {
    actor: params.actor,
    action: 'events.accepted',
    target: asset.id,
    detail: { from_ledger: from, through_ledger: params.through, reason: params.reason },
  });
  return { from };
}
