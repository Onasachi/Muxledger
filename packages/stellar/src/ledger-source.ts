import { StrKey, xdr } from '@stellar/stellar-sdk';
import { EventWindowExpiredError, RpcBehindError, RpcError, RpcTransportError } from './errors.js';
import {
  cursorScannedThrough,
  endOfLedgerCursor,
  formatEventId,
  parseEventId,
} from './event-id.js';
import type { ContractEvent, EventPage, EventSource } from './event-source.js';
import { closeTime, type RawLedger, type RpcClient, type TopicFilter } from './rpc.js';
import { spentNonces } from './transaction.js';
import { decodeXdr } from './xdr.js';

export interface LedgerMetaSourceOptions {
  /** An RPC with full history (or with a longer window than the primary one). */
  rpc: RpcClient;
  /** Ledgers per page, up to 200. Mainnet ledgers are several hundred KB each. */
  limit?: number;
}

/**
 * Rebuilds events from raw ledger metadata, for ledgers that have left the event
 * window of the primary RPC.
 *
 * It produces exactly the same event IDs as `getEvents`, so a backfill can overlap
 * live ingestion without double-crediting anything.
 */
export class LedgerMetaSource implements EventSource {
  readonly #rpc: RpcClient;
  readonly #most: number;
  /** Ledgers to ask for next. Fewer after a page that was too much to ask. */
  #limit: number;
  /** Transactions of the last page that had events of interest. */
  #metas = new Map<string, xdr.TransactionMeta>();

  constructor({ rpc, limit = 20 }: LedgerMetaSourceOptions) {
    this.#rpc = rpc;
    this.#most = limit;
    this.#limit = limit;
  }

  async read(cursor: string, filters: TopicFilter[], signal?: AbortSignal): Promise<EventPage> {
    const position = parseEventId(cursor);
    const start = cursorScannedThrough(cursor) + 1;
    const matches = compileFilters(filters);

    let result: Awaited<ReturnType<RpcClient['getLedgers']>> | null = null;
    while (!result) {
      const asked = this.#limit;
      try {
        result = await this.#rpc.getLedgers(start, asked, signal);
      } catch (error) {
        const range =
          error instanceof RpcError &&
          /oldest ledger: (\d+) and the latest ledger: (\d+)/.exec(error.message);
        if (range) {
          const [oldest, latest] = [Number(range[1]), Number(range[2])];
          if (start < oldest) throw new EventWindowExpiredError(start, oldest);
          if (start === latest + 1) {
            return { events: [], cursor, scannedThrough: latest, latestLedger: latest };
          }
          if (start > latest) throw new RpcBehindError(start, latest);
        }
        if (signal?.aborted) throw error;
        // Perhaps it was too much to ask: ledgers can be large, and answers have limits.
        this.#limit = Math.max(1, Math.floor(asked / 2));
        // If that is certain, less is asked for at once. Whoever runs once has no other chance.
        const tooMuch = error instanceof RpcTransportError && error.final;
        if (!tooMuch || asked === 1) throw error;
      }
    }
    this.#limit = Math.min(this.#most, this.#limit + 1);

    this.#metas = new Map();
    const events: ContractEvent[] = [];
    let last = start - 1;
    for (const ledger of result.ledgers ?? []) {
      // Skipping a ledger here would lose deposits without a trace.
      if (ledger.sequence !== last + 1) {
        throw new Error(`ledger gap: expected ${last + 1}, got ${ledger.sequence}`);
      }
      last = ledger.sequence;
      const body = bodyOf(decodeXdr(xdr.LedgerCloseMeta, ledger.metadataXdr));
      const found = eventsOf(body, ledger.sequence).filter(
        (event) => isAfter(event, position) && matches(event),
      );
      events.push(...found);
      const wanted = new Set(found.map((e) => e.txHash));
      for (const tx of body.txProcessing) {
        const hash = tx.result.transactionHash.toString();
        if (wanted.has(hash)) this.#metas.set(hash, tx.txApplyProcessing);
      }
    }
    return {
      events,
      cursor: last < start ? cursor : endOfLedgerCursor(last),
      scannedThrough: last,
      latestLedger: result.latestLedger,
      latestClosedAt: closeTime(result.latestLedgerCloseTime),
    };
  }

  async spentNonces(txHash: string, ledger: number, account: string, signal?: AbortSignal) {
    const known = this.#metas.get(txHash);
    if (known) return spentNonces(known, account);
    const { ledgers } = await this.#rpc.getLedgers(ledger, 1, signal);
    const raw = ledgers?.[0];
    if (!raw || raw.sequence !== ledger) return null;
    const { txProcessing } = bodyOf(decodeXdr(xdr.LedgerCloseMeta, raw.metadataXdr));
    const tx = txProcessing.find(({ result }) => result.transactionHash.toString() === txHash);
    return tx ? spentNonces(tx.txApplyProcessing, account) : null;
  }
}

function isAfter(event: ContractEvent, after: ReturnType<typeof parseEventId>): boolean {
  const p = parseEventId(event.id);
  return (
    (p.ledger - after.ledger || p.tx - after.tx || p.op - after.op || p.event - after.event) > 0
  );
}

/** Close time with CAP-88 millisecond resolution where the ledger has it. */
export function closeTimeOf(header: xdr.LedgerHeader): Date {
  const { closeTime, ext } = header.scpValue;
  switch (ext.type) {
    case 'stellarValueSignedMs':
      return new Date(Number(ext.signedMsValue.closeTimeMs));
    case 'stellarValueEmptyTxSetMs':
      return new Date(Number(ext.proposedMsValue.closeTimeMs));
    default:
      return new Date(Number(closeTime) * 1_000);
  }
}

/** Every contract event of a ledger, in application order, with RPC-identical IDs. */
export function eventsOfLedger(ledger: RawLedger): ContractEvent[] {
  return eventsOf(bodyOf(decodeXdr(xdr.LedgerCloseMeta, ledger.metadataXdr)), ledger.sequence);
}

function eventsOf(body: ReturnType<typeof bodyOf>, sequence: number): ContractEvent[] {
  const closedAt = closeTimeOf(body.ledgerHeader.header);
  const events: ContractEvent[] = [];

  body.txProcessing.forEach((tx, i) => {
    const txHash = tx.result.transactionHash.toString();
    const applied = tx.txApplyProcessing;
    // Contract events live in V4 operation metadata since Protocol 23. Muxed
    // contract destinations exist only since Protocol 30.
    if (applied.type !== 'v4') return;

    applied.v4.operations.forEach((operation, op) => {
      operation.events.forEach((event, index) => {
        if (event.type.name !== 'contract' || !event.contractId || event.body.type !== 'v0') return;
        events.push({
          id: formatEventId({ ledger: sequence, tx: i + 1, op, event: index }),
          ledger: sequence,
          txHash,
          opIndex: op,
          eventIndex: index,
          closedAt,
          contractId: StrKey.encodeContract(event.contractId.toBytes()),
          topics: event.body.v0.topics,
          data: event.body.v0.data,
        });
      });
    });
  });
  return events;
}

function bodyOf(meta: xdr.LedgerCloseMeta) {
  return meta.type === 'v0' ? meta.v0 : meta.type === 'v1' ? meta.v1 : meta.v2;
}

/** Client-side equivalent of the server's event filters. */
function compileFilters(filters: TopicFilter[]): (event: ContractEvent) => boolean {
  return (event) => {
    const topics = event.topics.map((t) => t.toXdr('base64'));
    return filters.some(
      (f) =>
        (!f.contractIds?.length || f.contractIds.includes(event.contractId)) &&
        (!f.topics?.length || f.topics.some((pattern) => matchTopics(pattern, topics))),
    );
  };
}

function matchTopics(pattern: string[], topics: string[]): boolean {
  const open = pattern.at(-1) === '**';
  const fixed = open ? pattern.slice(0, -1) : pattern;
  if (open ? topics.length < fixed.length : topics.length !== fixed.length) return false;
  return fixed.every((segment, i) => segment === '*' || segment === topics[i]);
}
