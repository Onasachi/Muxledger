import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { EventWindowExpiredError, RpcBehindError, RpcError } from './errors.js';
import { cursorScannedThrough, endOfLedgerCursor, parseEventId } from './event-id.js';
import { closeTime, type RawEvent, type RpcClient, type TopicFilter } from './rpc.js';
import { spentNonces } from './transaction.js';
import { decodeXdr } from './xdr.js';

/** A contract event, not yet interpreted. */
export interface ContractEvent {
  /** Deterministic, see `event-id.ts`. */
  id: string;
  ledger: number;
  txHash: string;
  opIndex: number;
  /** Index within the operation. */
  eventIndex: number;
  /**
   * Ledger close time. Whole seconds when read through `getEvents`, milliseconds
   * (CAP-88) when read from ledger metadata. Order events by `id`, never by time:
   * consecutive ledgers can close within the same second.
   */
  closedAt: Date;
  contractId: string;
  topics: xdr.ScVal[];
  data: xdr.ScVal;
}

export interface EventPage {
  events: ContractEvent[];
  /** Resume from here. */
  cursor: string;
  /** Every event up to and including this ledger has been delivered. */
  scannedThrough: number;
  /** Latest ledger known to the source. */
  latestLedger: number;
  /** When that closed, if the source says. */
  latestClosedAt?: Date | null;
}

export interface EventSource {
  /** Reads the next page after `cursor`. */
  read(cursor: string, filters: TopicFilter[], signal?: AbortSignal): Promise<EventPage>;
  /**
   * Nonces that authorizations of `account` spent in a transaction, or null if the source
   * does not know the transaction (yet).
   */
  spentNonces(
    txHash: string,
    ledger: number,
    account: string,
    signal?: AbortSignal,
  ): Promise<bigint[] | null>;
}

// Server-side limits of getEvents.
const MAX_FILTERS = 5;
const MAX_CONTRACTS_PER_FILTER = 5;

const symbol = (name: string) => xdr.ScVal.scvSymbol(name).toXdr('base64');

/**
 * Filters for every event that moves `account`'s balance of `contractIds`.
 *
 * Mint matters as much as transfer: a Stellar Asset Contract emits `mint` instead
 * of `transfer` when the issuer is the sender, and `burn` when the issuer is the
 * recipient. Clawback is the issuer taking funds back.
 */
export function balanceEventFilters(account: string, contractIds: string[]): TopicFilter[] {
  const holder = new Address(account).toScVal().toXdr('base64');
  const topics = [
    [symbol('transfer'), '*', holder, '**'],
    [symbol('mint'), holder, '**'],
    [symbol('transfer'), holder, '**'],
    [symbol('burn'), holder, '**'],
    [symbol('clawback'), holder, '**'],
  ];
  // An empty contract list would match *every* contract, the opposite of what a
  // caller with no assets means.
  if (contractIds.length === 0) throw new Error('at least one contract ID is required');

  if (contractIds.length > MAX_FILTERS * MAX_CONTRACTS_PER_FILTER) {
    // Too many to list: match on topics and let the caller drop the rest.
    return [{ type: 'contract', topics }];
  }
  const filters: TopicFilter[] = [];
  for (let i = 0; i < contractIds.length; i += MAX_CONTRACTS_PER_FILTER) {
    filters.push({
      type: 'contract',
      contractIds: contractIds.slice(i, i + MAX_CONTRACTS_PER_FILTER),
      topics,
    });
  }
  return filters;
}

/** Filters for incoming token events from any contract. */
export function incomingEventFilters(account: string): TopicFilter[] {
  const holder = new Address(account).toScVal().toXdr('base64');
  return [
    {
      type: 'contract',
      topics: [
        [symbol('transfer'), '*', holder, '**'],
        [symbol('mint'), holder, '**'],
      ],
    },
  ];
}

/**
 * Filters for what arrives at anybody, in any of `contractIds`: transfers, and what the issuer
 * mints. The caller keeps what arrives at the addresses that it watches.
 */
export function depositEventFilters(contractIds: string[]): TopicFilter[] {
  const topics = [
    [symbol('transfer'), '*', '*', '**'],
    [symbol('mint'), '*', '**'],
  ];
  if (contractIds.length === 0) throw new Error('at least one contract ID is required');
  if (contractIds.length > MAX_FILTERS * MAX_CONTRACTS_PER_FILTER) {
    return [{ type: 'contract', topics }];
  }
  const filters: TopicFilter[] = [];
  for (let i = 0; i < contractIds.length; i += MAX_CONTRACTS_PER_FILTER) {
    filters.push({
      type: 'contract',
      contractIds: contractIds.slice(i, i + MAX_CONTRACTS_PER_FILTER),
      topics,
    });
  }
  return filters;
}

export interface RpcEventSourceOptions {
  rpc: RpcClient;
  /** Events per page, up to 10000. */
  limit?: number;
}

/** Reads events with `getEvents`. */
export class RpcEventSource implements EventSource {
  readonly #rpc: RpcClient;
  readonly #limit: number;

  constructor({ rpc, limit = 1_000 }: RpcEventSourceOptions) {
    this.#rpc = rpc;
    this.#limit = limit;
  }

  async read(cursor: string, filters: TopicFilter[], signal?: AbortSignal): Promise<EventPage> {
    try {
      return await this.#fetch({ cursor }, filters, signal);
    } catch (error) {
      const explained = explainRangeError(error, parseEventId(cursor).ledger);
      // A cursor that ends right before the window is refused as too old, although
      // nothing is missing: the next ledger is the oldest one there is.
      if (
        explained instanceof EventWindowExpiredError &&
        cursorScannedThrough(cursor) + 1 >= explained.oldestLedger
      ) {
        return this.#fetch({ startLedger: explained.oldestLedger }, filters, signal);
      }
      throw explained;
    }
  }

  async #fetch(
    position: { cursor: string } | { startLedger: number },
    filters: TopicFilter[],
    signal?: AbortSignal,
  ): Promise<EventPage> {
    const page = await this.#rpc.getEvents(
      'cursor' in position
        ? { filters, pagination: { cursor: position.cursor, limit: this.#limit } }
        : { filters, startLedger: position.startLedger, pagination: { limit: this.#limit } },
      signal,
    );
    return {
      // `type: contract` excludes diagnostic events, and only events of successful
      // invocations are contract events. There is deliberately no check of
      // `inSuccessfulContractCall`: RPC 30 removed the field, so requiring it would
      // silently ignore every deposit.
      events: (page.events ?? []).map(parseRawEvent),
      cursor: page.cursor,
      scannedThrough: cursorScannedThrough(page.cursor),
      latestLedger: page.latestLedger,
      latestClosedAt: closeTime(page.latestLedgerCloseTime),
    };
  }

  async spentNonces(txHash: string, _ledger: number, account: string, signal?: AbortSignal) {
    const tx = await this.#rpc.getTransaction(txHash, signal);
    if (tx.status !== 'SUCCESS' || !tx.resultMetaXdr) return null;
    return spentNonces(tx.resultMetaXdr, account);
  }
}

/** An event of an account's balance, by its ID, or null if its ledger does not have it. */
export async function findEvent(
  source: EventSource,
  account: string,
  event: { id: string; token: string },
): Promise<ContractEvent | null> {
  const { ledger } = parseEventId(event.id);
  const filters = balanceEventFilters(account, [event.token]);
  for (let cursor = endOfLedgerCursor(ledger - 1); ; ) {
    const page = await source.read(cursor, filters);
    const found = page.events.find((e) => e.id === event.id);
    if (found) return found;
    if (page.scannedThrough >= ledger) return null;
    if (page.cursor === cursor) throw new RpcBehindError(ledger, page.latestLedger);
    cursor = page.cursor;
  }
}

/** Events of an account's balance of a token, after one ledger and up to another. */
export async function eventsBetween(
  source: EventSource,
  account: string,
  token: string,
  range: { after: number; through: number },
): Promise<ContractEvent[]> {
  const filters = balanceEventFilters(account, [token]);
  const events: ContractEvent[] = [];
  for (let cursor = endOfLedgerCursor(range.after); ; ) {
    const page = await source.read(cursor, filters);
    events.push(...page.events.filter((e) => e.ledger > range.after && e.ledger <= range.through));
    if (page.scannedThrough >= range.through) return events;
    if (page.cursor === cursor) throw new RpcBehindError(range.through, page.latestLedger);
    cursor = page.cursor;
  }
}

export function parseRawEvent(raw: RawEvent): ContractEvent {
  const { op, event, ledger } = parseEventId(raw.id);
  // Not up to contracts, but to the RPC alone.
  if (!/^[0-9a-f]{64}$/.test(raw.txHash)) {
    throw new Error(`the RPC served event ${raw.id} without the hash of a transaction`);
  }
  if (!StrKey.isValidContract(raw.contractId)) {
    throw new Error(`the RPC served event ${raw.id} of no contract`);
  }
  // What one contract emits must not stop us from reading what others do. An event that
  // cannot be decoded has no topics, and whoever needs it finds out.
  let topics: xdr.ScVal[] = [];
  let data: xdr.ScVal = xdr.ScVal.scvVoid();
  try {
    topics = (raw.topic ?? []).map((t) => decodeXdr(xdr.ScVal, t));
    data = decodeXdr(xdr.ScVal, raw.value);
  } catch {
    topics = [];
  }
  return {
    id: raw.id,
    ledger,
    txHash: raw.txHash,
    opIndex: op,
    eventIndex: event,
    closedAt: new Date(raw.ledgerClosedAt),
    contractId: raw.contractId,
    topics,
    data,
  };
}

/**
 * `getEvents` reports "too old" and "not there yet" with the same error, and the
 * difference matters: the first needs a backfill, the second just patience.
 */
function explainRangeError(error: unknown, requested: number): unknown {
  if (!(error instanceof RpcError)) return error;
  const range = /ledger range: (\d+) - (\d+)/.exec(error.message);
  if (!range) return error;
  const [oldest, latest] = [Number(range[1]), Number(range[2])];
  if (requested < oldest) return new EventWindowExpiredError(requested, oldest);
  if (requested > latest) return new RpcBehindError(requested, latest);
  return error;
}
