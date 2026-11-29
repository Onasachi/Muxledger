import { StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { EventWindowExpiredError, RpcBehindError, RpcError } from './errors.js';
import {
  cursorScannedThrough,
  endOfLedgerCursor,
  formatEventId,
  parseEventId,
} from './event-id.js';
import type { ContractEvent, EventPage, EventSource } from './event-source.js';
import type { RawLedger, RpcClient, TopicFilter } from './rpc.js';
import { extractAuthNonces } from './transaction.js';

export interface LedgerMetaSourceOptions {
  /** An RPC with full history (or with a longer window than the primary one). */
  rpc: RpcClient;
  networkPassphrase: string;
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
  readonly #passphrase: string;
  readonly #limit: number;

  constructor({ rpc, networkPassphrase, limit = 20 }: LedgerMetaSourceOptions) {
    this.#rpc = rpc;
    this.#passphrase = networkPassphrase;
    this.#limit = limit;
  }

  async read(cursor: string, filters: TopicFilter[], signal?: AbortSignal): Promise<EventPage> {
    const position = parseEventId(cursor);
    const start = cursorScannedThrough(cursor) + 1;
    const matches = compileFilters(filters);

    let result: Awaited<ReturnType<RpcClient['getLedgers']>>;
    try {
      result = await this.#rpc.getLedgers(start, this.#limit, signal);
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
      throw error;
    }

    const events: ContractEvent[] = [];
    let last = start - 1;
    for (const ledger of result.ledgers ?? []) {
      // Skipping a ledger here would lose deposits without a trace.
      if (ledger.sequence !== last + 1) {
        throw new Error(`ledger gap: expected ${last + 1}, got ${ledger.sequence}`);
      }
      last = ledger.sequence;
      for (const event of eventsOfLedger(ledger)) {
        if (isAfter(event, position) && matches(event)) events.push(event);
      }
    }
    return {
      events,
      cursor: last < start ? cursor : endOfLedgerCursor(last),
      scannedThrough: last,
      latestLedger: result.latestLedger,
    };
  }

  async authNonces(txHash: string, ledger: number, account: string, signal?: AbortSignal) {
    const { ledgers } = await this.#rpc.getLedgers(ledger, 1, signal);
    const raw = ledgers?.[0];
    if (!raw || raw.sequence !== ledger) return null;
    const meta = xdr.LedgerCloseMeta.fromXdr(raw.metadataXdr, 'base64');
    for (const envelope of envelopesOf(meta)) {
      if (hashOf(envelope, this.#passphrase) === txHash) {
        return extractAuthNonces(envelope, account);
      }
    }
    return null;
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
  const meta = xdr.LedgerCloseMeta.fromXdr(ledger.metadataXdr, 'base64');
  const body = meta.type === 'v0' ? meta.v0 : meta.type === 'v1' ? meta.v1 : meta.v2;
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
          id: formatEventId({ ledger: ledger.sequence, tx: i + 1, op, event: index }),
          ledger: ledger.sequence,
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

function* envelopesOf(meta: xdr.LedgerCloseMeta): Generator<xdr.TransactionEnvelope> {
  if (meta.type === 'v0') {
    yield* meta.v0.txSet.txs;
    return;
  }
  const { txSet } = meta.type === 'v1' ? meta.v1 : meta.v2;
  for (const phase of txSet.v1TxSet.phases) {
    if (phase.type === 'v0Components') {
      for (const component of phase.v0Components) yield* component.txsMaybeDiscountedFee.txs;
    } else {
      // CAP-63 parallel phase: stages of clusters of transactions.
      for (const stage of phase.parallelTxsComponent.executionStages) {
        for (const cluster of stage) yield* cluster;
      }
    }
  }
}

function hashOf(envelope: xdr.TransactionEnvelope, passphrase: string): string {
  const hash = TransactionBuilder.fromXdr(envelope, passphrase).hash();
  return Buffer.from(hash).toString('hex');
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
