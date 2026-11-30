import {
  balanceEventFilters,
  type ContractEvent,
  cursorScannedThrough,
  decodeTokenEvent,
  type EventPage,
  type EventSource,
  EventWindowExpiredError,
  endOfLedgerCursor,
  incomingEventFilters,
  isTransient,
  parseEventId,
  RpcBehindError,
  sleep,
  type TokenEvent,
  type TopicFilter,
} from '@muxledger/stellar';

/** A decoded token event, ready to be stored. */
export interface TokenEventRecord extends TokenEvent {
  id: string;
  ledger: number;
  txHash: string;
  opIndex: number;
  eventIndex: number;
  closedAt: Date;
  /** Contract that emitted the event. */
  token: string;
  /** For events that take money out of the account: the nonces it spent. */
  spentNonces: bigint[] | null;
}

export interface IngestTarget {
  /** Account whose balance is followed. */
  account: string;
  /** Token contracts to follow. Ignored in `incoming` mode. */
  tokens: string[];
  /** Where to resume. */
  cursor: string;
}

export interface IngestBatch {
  /** Cursor the batch was read from. */
  from: string;
  /** Cursor to store. */
  to: string;
  /** Ledger that is complete once this batch is stored. */
  ledger: number;
  latestLedger: number;
  /** When the latest ledger closed, if the source says. */
  latestClosedAt: Date | null;
  /** The tokens that were looked for. */
  tokens: string[];
  events: TokenEventRecord[];
}

export interface IngestSink {
  /** What to follow and where to resume. Asked before every poll. */
  target(): Promise<IngestTarget>;
  /**
   * Stores events and progress in one transaction, or neither.
   *
   * Must tolerate events it has seen before, and must return false, storing nothing,
   * if the stored cursor is no longer `batch.from`, or if there are tokens to follow
   * which are not among `batch.tokens`.
   */
  commit(batch: IngestBatch): Promise<boolean>;
}

export interface IngestorOptions {
  source: EventSource;
  /** Read from when the position has left the source's event window. */
  backfill?: EventSource;
  sink: IngestSink;
  /**
   * `balance` follows everything that changes the account's balance of the given
   * tokens, and stops at anything it does not understand. `incoming` watches tokens
   * of any contract, and skips what it does not understand.
   */
  mode?: 'balance' | 'incoming';
  /** Events stored per transaction. */
  batchSize?: number;
  /** Pause between polls once caught up. */
  pollMs?: number;
  /** In `incoming` mode: give up on older ledgers rather than fall further behind. */
  maxLag?: number;
  onPoll?: (result: PollResult) => void;
  onError?: (error: unknown, retryInMs: number) => void;
}

export interface PollResult {
  events: number;
  ledger: number;
  latestLedger: number;
  caughtUp: boolean;
  /** Whether there was progress. */
  moved: boolean;
  backfilling: boolean;
}

/** An event of a followed token that cannot be understood. */
export class UndecodableEventError extends Error {
  override readonly name = 'UndecodableEventError';
  constructor(
    readonly eventId: string,
    reason: string,
  ) {
    super(`cannot decode event ${eventId}: ${reason}`);
  }
}

/** Transaction details are not available yet, e.g. from a lagging replica. */
export class TransactionUnavailableError extends Error {
  override readonly name = 'TransactionUnavailableError';
  constructor(readonly txHash: string) {
    super(`transaction ${txHash} is not available yet`);
  }
}

// Ledgers to stay on the backfill source past the edge of the window, so that the
// moving edge does not overtake us between two calls.
const WINDOW_MARGIN = 100;

/** Not much longer than nobody reads anyway, because others wonder whether anybody does. */
const MAX_PAUSE_MS = 10_000;

/**
 * Reads token events and hands them to a sink, exactly once and in order.
 *
 * Exactly-once comes from the sink storing events and cursor together. Whatever
 * happens in between - a crash, an RPC outage, a duplicate page - reading resumes from
 * the last stored cursor and nothing is lost or repeated.
 */
export class Ingestor {
  readonly #source: EventSource;
  readonly #backfill: EventSource | undefined;
  readonly #sink: IngestSink;
  readonly #mode: 'balance' | 'incoming';
  readonly #batchSize: number;
  readonly #pollMs: number;
  readonly #maxLag: number;
  readonly #onPoll: ((result: PollResult) => void) | undefined;
  readonly #onError: ((error: unknown, retryInMs: number) => void) | undefined;
  /** Use the backfill source up to this ledger. */
  #backfillUntil = 0;
  /** What transactions spent, according to whoever was asked. */
  readonly #nonces = new Map<string, bigint[]>();
  /** Where this reading got to. */
  #position: string | null = null;

  constructor(options: IngestorOptions) {
    this.#source = options.source;
    this.#backfill = options.backfill;
    this.#sink = options.sink;
    this.#mode = options.mode ?? 'balance';
    this.#batchSize = options.batchSize ?? 200;
    this.#pollMs = options.pollMs ?? 1_000;
    this.#maxLag = options.maxLag ?? 2_000;
    this.#onPoll = options.onPoll;
    this.#onError = options.onError;
  }

  /** Polls until aborted. Errors are reported and retried with backoff. */
  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let pause = this.#pollMs;
      try {
        const result = await this.pollOnce(signal);
        failures = 0;
        // A source that stands still is not asked again and again.
        if (!result.caughtUp && result.moved) pause = 0;
      } catch (error) {
        if (signal.aborted) return;
        failures += 1;
        pause = Math.min(MAX_PAUSE_MS, this.#pollMs * 2 ** Math.min(failures, 8));
        this.#onError?.(error, pause);
      }
      await sleep(pause, signal).catch(() => {});
    }
  }

  /** Reads and stores one page. */
  async pollOnce(signal?: AbortSignal): Promise<PollResult> {
    const target = await this.#sink.target();
    if (this.#mode === 'balance' && target.tokens.length === 0) {
      const nothing = { events: 0, ledger: 0, latestLedger: 0, backfilling: false };
      return { ...nothing, caughtUp: true, moved: false };
    }
    // Somebody wants ledgers to be read again: perhaps because an answer was wrong.
    if (target.cursor !== this.#position) this.#nonces.clear();
    this.#position = target.cursor;
    const filters =
      this.#mode === 'balance'
        ? balanceEventFilters(target.account, target.tokens)
        : incomingEventFilters(target.account);

    const { page, backfilling, from } = await this.#read(target.cursor, filters, signal);
    const { seen, complete, events } = await this.#store(
      { ...page, from, source: backfilling ? this.#backfill! : this.#source },
      target,
      signal,
    );
    const result: PollResult = {
      events,
      ledger: seen,
      latestLedger: page.latestLedger,
      caughtUp: complete && page.scannedThrough >= page.latestLedger,
      // If somebody else moved the cursor, there is something new to read.
      moved: page.cursor !== from || !complete,
      backfilling,
    };
    this.#onPoll?.(result);
    return result;
  }

  async #read(
    cursor: string,
    filters: TopicFilter[],
    signal?: AbortSignal,
  ): Promise<{ page: EventPage; backfilling: boolean; from: string }> {
    const position = parseEventId(cursor).ledger;
    if (this.#backfill && position < this.#backfillUntil) {
      const page = await this.#backfill.read(cursor, filters, signal);
      return { page, backfilling: true, from: cursor };
    }
    try {
      const page = await this.#source.read(cursor, filters, signal);
      if (this.#mode === 'incoming' && page.latestLedger - page.scannedThrough > this.#maxLag) {
        // Best effort: a flood of worthless tokens must not become a backlog.
        const skipTo = endOfLedgerCursor(page.latestLedger - 1);
        return {
          page: { ...page, cursor: skipTo, scannedThrough: page.latestLedger - 1 },
          backfilling: false,
          from: cursor,
        };
      }
      return { page, backfilling: false, from: cursor };
    } catch (error) {
      if (!(error instanceof EventWindowExpiredError)) throw error;
      if (this.#mode === 'incoming') {
        const skipTo = endOfLedgerCursor(error.oldestLedger + WINDOW_MARGIN);
        const ledger = error.oldestLedger + WINDOW_MARGIN;
        return {
          page: { events: [], cursor: skipTo, scannedThrough: ledger, latestLedger: ledger + 1 },
          backfilling: false,
          from: cursor,
        };
      }
      // Never skip ahead here: the gap may contain deposits.
      if (!this.#backfill) throw error;
      this.#backfillUntil = error.oldestLedger + WINDOW_MARGIN;
      const page = await this.#backfill.read(cursor, filters, signal);
      return { page, backfilling: true, from: cursor };
    }
  }

  async #decode(
    event: ContractEvent,
    target: IngestTarget,
    source: EventSource,
    signal?: AbortSignal,
  ): Promise<TokenEventRecord | null> {
    // With many tokens the server cannot filter by contract, so it happens here.
    if (this.#mode === 'balance' && !target.tokens.includes(event.contractId)) return null;

    const decoded = decodeTokenEvent(event.topics, event.data);
    if (!decoded.ok) {
      if (this.#mode === 'incoming') return null;
      // Skipping it could lose a deposit. Stopping cannot.
      throw new UndecodableEventError(event.id, decoded.reason);
    }

    let spentNonces: bigint[] | null = null;
    if (this.#mode === 'balance' && decoded.event.from === target.account) {
      spentNonces = await this.#noncesOf(event, target.account, source, signal);
    }
    return {
      ...decoded.event,
      id: event.id,
      ledger: event.ledger,
      txHash: event.txHash,
      opIndex: event.opIndex,
      eventIndex: event.eventIndex,
      closedAt: event.closedAt,
      token: event.contractId,
      spentNonces,
    };
  }

  async #noncesOf(
    event: ContractEvent,
    account: string,
    source: EventSource,
    signal?: AbortSignal,
  ): Promise<bigint[]> {
    const known = this.#nonces.get(event.txHash);
    if (known) return known;
    let nonces = await source.spentNonces(event.txHash, event.ledger, account, signal);
    if (nonces === null && this.#backfill && source !== this.#backfill) {
      // An RPC can keep transactions for less time than events.
      nonces = await this.#backfill
        .spentNonces(event.txHash, event.ledger, account, signal)
        .catch(() => null);
    }
    if (nonces === null) throw new TransactionUnavailableError(event.txHash);
    // Asking costs a request, and a page that has to be read again asks again.
    for (const oldest of this.#nonces.keys()) {
      if (this.#nonces.size < 1_000) break;
      this.#nonces.delete(oldest);
    }
    this.#nonces.set(event.txHash, nonces);
    return nonces;
  }

  /**
   * Decodes and stores a page in batches, so that what was done before something went
   * wrong does not have to be done again.
   */
  async #store(
    page: EventPage & { from: string; source: EventSource },
    target: IngestTarget,
    signal?: AbortSignal,
  ): Promise<{ events: number; seen: number; complete: boolean }> {
    let { from } = page;
    let [read, stored, seen] = [0, 0, cursorScannedThrough(page.from)];
    do {
      const batch = page.events.slice(read, read + this.#batchSize);
      const isLast = read + batch.length >= page.events.length;
      const events: TokenEventRecord[] = [];
      for (const event of batch) {
        const record = await this.#decode(event, target, page.source, signal);
        if (record) events.push(record);
      }
      // An event ID is a valid cursor, so a batch can end in the middle of a page.
      const to = isLast ? page.cursor : batch.at(-1)!.id;
      const ledger = isLast ? page.scannedThrough : cursorScannedThrough(to);
      const committed = await this.#sink.commit({
        from,
        to,
        ledger,
        latestLedger: page.latestLedger,
        latestClosedAt: page.latestClosedAt ?? null,
        tokens: target.tokens,
        events,
      });
      // Someone moved the cursor. Start over from wherever it is now.
      if (!committed) return { events: stored, seen, complete: false };
      read += batch.length;
      stored += events.length;
      seen = ledger;
      from = to;
      this.#position = to;
    } while (read < page.events.length);
    return { events: stored, seen, complete: true };
  }
}

/** Nodes behind one address differ by a few ledgers. */
const NORMAL_LAG = 20;

/** True for conditions that pass by themselves, as opposed to ones that need a human. */
export function isExpectedInterruption(error: unknown): boolean {
  return (
    isTransient(error) ||
    (error instanceof RpcBehindError && error.requestedLedger - error.latestLedger <= NORMAL_LAG) ||
    error instanceof TransactionUnavailableError
  );
}
