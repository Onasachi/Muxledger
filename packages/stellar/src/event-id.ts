/**
 * RPC event IDs and cursors.
 *
 * An event ID is `<TOID>-<event index>`: a 19-digit TOID (SEP-35) packing ledger,
 * transaction and operation, then a 10-digit event index *within that operation*.
 * IDs are a pure function of ledger contents, so the same event has the same ID on
 * every RPC node, and one rebuilt from raw ledger metadata.
 */

export interface EventPosition {
  ledger: number;
  /** 1-based application order of the transaction. */
  tx: number;
  /** 0-based operation index. */
  op: number;
  /** 0-based event index within the operation. */
  event: number;
}

const TX_MAX = 0xfffff;
const OP_MAX = 0xfff;
const EVENT_MAX = 0xffffffff;

export function formatEventId({ ledger, tx, op, event }: EventPosition): string {
  const toid = (BigInt(ledger) << 32n) | (BigInt(tx) << 12n) | BigInt(op);
  return `${toid.toString().padStart(19, '0')}-${event.toString().padStart(10, '0')}`;
}

export function parseEventId(id: string): EventPosition {
  const match = /^(\d{1,19})-(\d{1,10})$/.exec(id);
  if (!match) throw new Error(`not an event ID: ${id}`);
  const toid = BigInt(match[1]!);
  return {
    ledger: Number(toid >> 32n),
    tx: Number((toid >> 12n) & BigInt(TX_MAX)),
    op: Number(toid & BigInt(OP_MAX)),
    event: Number(match[2]!),
  };
}

/** Whether an event, or a cursor, comes after another. */
export function isAfter(id: string, other: string): boolean {
  const [a, b] = [parseEventId(id), parseEventId(other)];
  for (const part of ['ledger', 'tx', 'op', 'event'] as const) {
    if (a[part] !== b[part]) return a[part] > b[part];
  }
  return false;
}

/** The cursor that means "everything up to and including `ledger` has been read". */
export function endOfLedgerCursor(ledger: number): string {
  return formatEventId({ ledger, tx: TX_MAX, op: OP_MAX, event: EVENT_MAX });
}

/** Comes before every event of a ledger, and after every one of the ledger before, as text. */
export function startOfLedger(ledger: number): string {
  return (BigInt(ledger) << 32n).toString().padStart(19, '0');
}

/**
 * The last ledger that a cursor fully covers.
 *
 * This is the only safe way to learn how far a scan got. A page shorter than the
 * requested limit does *not* mean the scan reached the tip: RPC also cuts pages by
 * response size and by scan length.
 */
export function cursorScannedThrough(cursor: string): number {
  const p = parseEventId(cursor);
  const covered = p.tx === TX_MAX && p.op === OP_MAX && p.event === EVENT_MAX;
  return covered ? p.ledger : p.ledger - 1;
}
