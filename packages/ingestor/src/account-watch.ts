import {
  type ContractEvent,
  decodeTokenEvent,
  depositEventFilters,
  type EventSource,
  EventWindowExpiredError,
  endOfLedgerCursor,
  sleep,
} from '@muxledger/stellar';

/** Something that arrived at an address, as the chain says. */
export interface SeenDeposit {
  eventId: string;
  /** The asset's contract. */
  contract: string;
  to: string;
  /** Null when the issuer minted it. */
  from: string | null;
  amount: bigint;
  toMuxedId: bigint | null;
  txHash: string;
  ledger: number;
  closedAt: Date;
}

export interface WatchPosition {
  /** Empty: nothing was read yet. */
  cursor: string;
  ledger: number;
}

/** Where the watch keeps its position and what it saw, together. */
export interface AccountWatchStore {
  position(): Promise<WatchPosition>;
  /** The asset contracts of every business whose customers hold accounts. */
  contracts(): Promise<string[]>;
  /**
   * Keeps what arrived at the accounts of customers among `deposits`, and moves the position from
   * `from` to `to`, in one transaction: what was seen is kept once, and nothing is skipped. Throws
   * if somebody else moved the position in the meantime. Returns how many deposits it kept.
   */
  record(from: string, to: WatchPosition, deposits: SeenDeposit[]): Promise<number>;
}

export interface AccountWatchOptions {
  source: EventSource;
  store: AccountWatchStore;
  /** The latest ledger, for where a first reading starts. */
  latestLedger(signal?: AbortSignal): Promise<number>;
  pollMs?: number;
  onPoll?(result: WatchResult): void;
  onError?(error: unknown, retryInMs: number): void;
  /** Ledgers that could not be read any more, and were skipped. */
  onSkip?(from: number, to: number): void;
}

export interface WatchResult {
  deposits: number;
  ledger: number;
  latestLedger: number;
  caughtUp: boolean;
}

/** Ledgers to stay past the edge of what the source keeps, which moves on as we read. */
const WINDOW_MARGIN = 100;
const MAX_PAUSE_MS = 10_000;

/**
 * Watches the chain for what arrives in the accounts that customers hold: one reading of the
 * transfers and mints of every asset that their businesses list, kept where they arrived at a
 * customer's account.
 *
 * Their money is on the chain whatever this sees: this is what businesses are told. What arrived
 * while the source no longer had it to give (after a long outage) is skipped, and said so.
 */
export class AccountWatch {
  readonly #o: AccountWatchOptions;

  constructor(options: AccountWatchOptions) {
    this.#o = options;
  }

  async run(signal: AbortSignal): Promise<void> {
    const pollMs = this.#o.pollMs ?? 2_000;
    let failures = 0;
    while (!signal.aborted) {
      let pause = pollMs;
      try {
        const result = await this.pollOnce(signal);
        failures = 0;
        if (!result.caughtUp) pause = 0;
      } catch (error) {
        if (signal.aborted) return;
        failures += 1;
        pause = Math.min(MAX_PAUSE_MS, pollMs * 2 ** Math.min(failures, 8));
        this.#o.onError?.(error, pause);
      }
      await sleep(pause, signal).catch(() => {});
    }
  }

  async pollOnce(signal?: AbortSignal): Promise<WatchResult> {
    const { source, store } = this.#o;
    const position = await store.position();
    const contracts = await store.contracts();
    if (position.cursor === '' || contracts.length === 0) {
      // A first reading, or nobody to watch yet: from now on.
      const latest = await this.#o.latestLedger(signal);
      const to = { cursor: endOfLedgerCursor(latest - 1), ledger: latest - 1 };
      if (to.ledger > position.ledger) await store.record(position.cursor, to, []);
      return { deposits: 0, ledger: to.ledger, latestLedger: latest, caughtUp: true };
    }

    let page: Awaited<ReturnType<EventSource['read']>>;
    try {
      page = await source.read(position.cursor, depositEventFilters(contracts), signal);
    } catch (error) {
      if (!(error instanceof EventWindowExpiredError)) throw error;
      const ledger = error.oldestLedger + WINDOW_MARGIN;
      this.#o.onSkip?.(position.ledger + 1, ledger);
      await store.record(position.cursor, { cursor: endOfLedgerCursor(ledger), ledger }, []);
      return { deposits: 0, ledger, latestLedger: ledger + 1, caughtUp: false };
    }

    const watched = new Set(contracts);
    const deposits = page.events.flatMap((event) =>
      watched.has(event.contractId) ? seen(event) : [],
    );
    const kept = await store.record(
      position.cursor,
      { cursor: page.cursor, ledger: Math.max(position.ledger, page.scannedThrough) },
      deposits,
    );
    const result = {
      deposits: kept,
      ledger: page.scannedThrough,
      latestLedger: page.latestLedger,
      caughtUp: page.scannedThrough >= page.latestLedger,
    };
    this.#o.onPoll?.(result);
    return result;
  }
}

/** What arrived somewhere, in an event: a transfer between two others, or a mint. */
function seen(event: ContractEvent): SeenDeposit[] {
  const decoded = decodeTokenEvent(event.topics, event.data);
  if (!decoded.ok) return [];
  const { type, to, from, amount, toMuxedId } = decoded.event;
  if ((type !== 'transfer' && type !== 'mint') || to === null || amount <= 0n || from === to) {
    return [];
  }
  return [
    {
      eventId: event.id,
      contract: event.contractId,
      to,
      from,
      amount,
      toMuxedId,
      txHash: event.txHash,
      ledger: event.ledger,
      closedAt: event.closedAt,
    },
  ];
}
