import {
  type Asset,
  comparedThrough,
  compareEvents,
  type Database,
  type EventDifference,
  eventsToCome,
  getCursor,
  getTenant,
  hasPool,
  ledgerTotalAt,
  listAssets,
  listTenants,
  MAX_APART,
  type Movement,
  movements,
  noticeGap,
  parseReconciliationRequest,
  pooled,
  type Reconciliation,
  recordReconciliation,
} from '@muxledger/core';
import {
  Alarm,
  balanceEventFilters,
  type ContractEvent,
  closeTime,
  decodeTokenEvent,
  type EventSource,
  EventWindowExpiredError,
  endOfLedgerCursor,
  isAfter,
  RpcBehindError,
  type RpcClient,
  RpcEventSource,
  readTokenBalance,
  sleep,
} from '@muxledger/stellar';

export interface Logger {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
  error(data: object, message: string): void;
}

export interface ReconcilerOptions {
  db: Database;
  /**
   * Where balances are read. Pointing this at a different provider than the ingestor
   * uses also catches an RPC that serves wrong events.
   */
  rpc: RpcClient;
  networkPassphrase: string;
  logger: Logger;
  /** Older events than `rpc` has. */
  archive?: EventSource;
  /** Time between full runs. */
  intervalMs?: number;
  /** How long to wait for ingestion to reach the ledger a balance was read at. */
  catchUpMs?: number;
  /** Tenants looked at at the same time. */
  concurrency?: number;
  onResult?: (result: ReconcileResult, asset: Asset) => void;
  /** Nothing is known about this asset, because it could not be looked at. */
  onError?: (error: unknown, asset: Asset) => void;
}

export type ReconcileResult =
  | Reconciliation
  /** Ingestion has not reached the ledger of the balance yet. */
  | { status: 'lagging'; behind: number }
  /** The RPC serves an old balance, or cannot say what happened. That it fits proves nothing. */
  | { status: 'stale'; reason: string };

/** A chain that has not moved for so long is an RPC that is stuck. */
const MAX_AGE_MS = 120_000;

/** Transactions that are asked for at the same time. */
const AT_ONCE = 10;
/** An answer may turn out to have been wrong. */
const NONCES_KNOWN_MS = 600_000;

/** More than a ledger can have. */
const MANY_EVENTS = 50_000;

/** Requests that arrive this close together are answered by one look. */
const GATHER_MS = 200;

/**
 * Compares what the pool holds on-chain with what the books say it should hold, both
 * as of the same ledger, and every event up to that ledger with the one in the books.
 *
 * Payouts wait for it: none is signed before the books were proven at or after the
 * ledger at which it was requested.
 */
export class Reconciler {
  readonly #o: ReconcilerOptions;
  readonly #concurrency: number;
  readonly #events: EventSource;
  /** As long as something differs, the same events are looked at again and again. */
  readonly #nonces = new Map<string, { at: number; nonces: bigint[] }>();

  constructor(options: ReconcilerOptions) {
    this.#o = options;
    this.#concurrency = options.concurrency ?? 8;
    this.#events = new RpcEventSource({ rpc: options.rpc });
  }

  /** Runs on a schedule, when a payout needs it, and after payouts settle. */
  async run(signal: AbortSignal): Promise<void> {
    const { db, logger, intervalMs = 300_000 } = this.#o;
    /** What to look at, by tenant. Null stands for all assets. */
    const due = new Map<string, Set<string> | null>();
    const running = new Map<string, Promise<void>>();
    const alarm = new Alarm();
    const ask = (tenantId: string, assetId: string | null) => {
      const wanted = due.get(tenantId);
      if (assetId === null || wanted === null) due.set(tenantId, null);
      else due.set(tenantId, (wanted ?? new Set()).add(assetId));
      alarm.ring();
    };
    const listen = (channel: string) =>
      db.listen(
        channel,
        (payload) => {
          const { tenantId, assetId } = parseReconciliationRequest(payload);
          ask(tenantId, assetId);
        },
        signal,
      );
    listen('muxledger_settled');
    listen('muxledger_reconcile');

    let next = 0;
    while (!signal.aborted) {
      if (Date.now() >= next) {
        next = Date.now() + intervalMs;
        try {
          for (const tenant of await listTenants(db)) if (hasPool(tenant)) ask(tenant.id, null);
        } catch (error) {
          logger.error({ err: error }, 'cannot list tenants');
          next = Date.now() + 5_000;
        }
      }
      // One tenant that lags must not hold up the others.
      for (const [tenantId, assets] of due) {
        if (running.size >= this.#concurrency) break;
        if (running.has(tenantId)) continue;
        due.delete(tenantId);
        const task = this.reconcileTenant(tenantId, assets, signal)
          .catch((error: unknown) => {
            logger.error({ err: error, tenant: tenantId }, 'reconciliation failed');
          })
          .then(() => {
            running.delete(tenantId);
            alarm.ring();
          });
        running.set(tenantId, task);
      }
      await alarm.wait(Math.max(0, next - Date.now()), signal);
      await sleep(GATHER_MS, signal).catch(() => {});
    }
    await Promise.all(running.values());
  }

  /** @param only assets a payout is waiting for; all of them, for the record, if null */
  async reconcileTenant(
    tenantId: string,
    only: ReadonlySet<string> | null = null,
    signal?: AbortSignal,
  ): Promise<ReconcileResult[]> {
    const results: ReconcileResult[] = [];
    for (const asset of await listAssets(this.#o.db, tenantId)) {
      if (signal?.aborted || (only && !only.has(asset.id))) continue;
      try {
        results.push(await this.reconcileAsset(asset, { forTheRecord: only === null, signal }));
      } catch (error) {
        if (signal?.aborted) break;
        // One unreadable asset must not hide the state of the others.
        this.#o.logger.error(
          { err: error, asset: asset.code, tenant: tenantId },
          'cannot reconcile',
        );
        this.#o.onError?.(error, asset);
      }
    }
    return results;
  }

  async reconcileAsset(
    asset: Asset,
    options: { forTheRecord?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<ReconcileResult> {
    const { db, rpc, networkPassphrase, logger } = this.#o;
    const tenant = pooled(await getTenant(db, asset.tenantId));
    const reading = await readTokenBalance(rpc, asset.contract, tenant.account, networkPassphrase);

    // The books can only be judged at a ledger they have reached.
    const behind = await this.#waitFor(tenant.id, reading.ledger, options.signal);
    const early = behind > 0 || reading.ledger < asset.openingLedger;
    const stale = await this.#staleness(tenant.id, reading.ledger, options.signal);
    if (stale === null && (await noticeGap(db, reading.ledger)).replaced) {
      const log = { ledger: reading.ledger };
      logger.error(log, 'this database was restored, or has taken over from another');
    }
    const events = early
      ? { differences: [] }
      : await this.#compareEvents(tenant.account, asset, reading.ledger, options.signal);
    const doubt = stale ?? events.unknown;
    let result: ReconcileResult;
    if (early) {
      result = { status: 'lagging', behind };
      logger.warn({ tenant: tenant.id, behind }, 'ingestion is behind; not reconciling');
    } else if (doubt && events.differences.length === 0 && (await this.#fits(asset, reading))) {
      result = { status: 'stale', reason: doubt };
      logger.error({ tenant: tenant.id, asset: asset.code, reason: doubt }, 'cannot reconcile');
    } else {
      result = await recordReconciliation(
        db,
        asset,
        {
          ledgerSeq: reading.ledger,
          onChain: reading.amount,
          differences: events.differences,
          detail: {
            authorized: reading.authorized,
            live_until_ledger: reading.liveUntilLedger,
          },
        },
        { forTheRecord: options.forTheRecord ?? true },
      );
      const log = {
        tenant: tenant.id,
        asset: asset.code,
        ledger: reading.ledger,
        onChain: reading.amount.toString(),
        difference: result.difference.toString(),
        ...(events.differences.length > 0 && { events: events.differences.slice(0, 20) }),
      };
      if (result.status === 'ok') logger.info(log, 'reconciled');
      else logger.error(log, 'RECONCILIATION MISMATCH');
    }
    this.#o.onResult?.(result, asset);
    return result;
  }

  /** What differs between the events of an asset and those that are booked. Judges nothing. */
  async differences(
    asset: Asset,
    signal?: AbortSignal,
  ): Promise<{ differences: EventDifference[]; unknown?: string }> {
    const { db, rpc, networkPassphrase } = this.#o;
    const tenant = pooled(await getTenant(db, asset.tenantId));
    const { ledger } = await readTokenBalance(
      rpc,
      asset.contract,
      tenant.account,
      networkPassphrase,
    );
    const behind = await this.#waitFor(tenant.id, ledger, signal);
    const unknown =
      behind > 0
        ? `ingestion is ${behind} ledgers behind`
        : await this.#staleness(tenant.id, ledger, signal);
    if (unknown !== null) return { differences: [], unknown };
    return this.#compareEvents(tenant.account, asset, ledger, signal);
  }

  /**
   * Compares the events that were booked up to a ledger with those that this RPC has. One
   * that invents a deposit, says that it was for somebody else, or leaves something out,
   * would otherwise only be noticed if the total changes.
   */
  async #compareEvents(
    account: string,
    asset: Asset,
    through: number,
    signal?: AbortSignal,
  ): Promise<{ differences: EventDifference[]; unknown?: string }> {
    const { db, archive } = this.#o;
    const filters = balanceEventFilters(account, [asset.contract]);
    const deadline = Date.now() + (this.#o.catchUpMs ?? 30_000);
    let from = await comparedThrough(db, asset);
    let cursor = endOfLedgerCursor(from);
    let source = this.#events;
    /** Seen, in a ledger that has not been read to its end. */
    let seen: Movement[] = [];
    while (from < through) {
      const page = await source.read(cursor, filters, signal).catch((error: unknown) => {
        if (error instanceof EventWindowExpiredError || error instanceof RpcBehindError) {
          return error;
        }
        throw error;
      });
      if (page instanceof EventWindowExpiredError) {
        if (archive && source !== archive) {
          source = archive;
          continue;
        }
        const unknown = `events after ledger ${from} cannot be compared: the RPC has them from ${page.oldestLedger}`;
        return { differences: [], unknown };
      }
      // (A cursor that goes back, or stays, could go on for ever.)
      const progress = !(page instanceof RpcBehindError) && isAfter(page.cursor, cursor);
      if (!progress) {
        // Another node behind the same address, a little later than the one with the balance.
        if (Date.now() >= deadline) {
          const unknown = `the RPC has balances of ledger ${through}, and events only through ${from}`;
          return { differences: [], unknown };
        }
        await sleep(200, signal);
        continue;
      }
      // (An RPC that repeats itself says nothing new about ledgers that were compared.)
      const fresh = page.events.filter((event) => event.ledger > from);
      for (let at = 0; at < fresh.length; at += AT_ONCE) {
        const some = fresh.slice(at, at + AT_ONCE);
        const understood = await Promise.all(
          some.map((event) => this.#understand(account, asset, event, source, deadline, signal)),
        );
        const missing = some[understood.indexOf(null)];
        if (missing) {
          const unknown = `the RPC does not have transaction ${missing.txHash} of ledger ${missing.ledger}, so what it spent cannot be compared`;
          return { differences: [], unknown };
        }
        seen.push(...understood.flatMap((movements) => movements ?? []));
      }
      cursor = page.cursor;
      const upTo = Math.min(page.scannedThrough, through);
      if (upTo <= from) {
        if (seen.length <= MANY_EVENTS) continue;
        const unknown = `the RPC has more events after ledger ${from} than fit into a ledger`;
        return { differences: [], unknown };
      }
      const result = await compareEvents(db, asset, {
        from,
        through: upTo,
        movements: seen.filter((m) => m.ledger <= upTo),
      });
      if (result === 'behind') {
        return { differences: [], unknown: `events are not booked through ledger ${upTo} yet` };
      }
      if (result === 'moved') {
        // Somebody else was faster, or wants them compared again.
        from = await comparedThrough(db, asset);
        cursor = endOfLedgerCursor(from);
        seen = [];
        source = this.#events;
        continue;
      }
      if (result.length > 0) return { differences: result };
      from = upTo;
      seen = seen.filter((m) => m.ledger > upTo);
    }
    return { differences: await eventsToCome(db, asset, through + MAX_APART) };
  }

  /**
   * What an event did to the pool. An event that cannot be understood is like no event in the
   * books. One that took something out also spent something: that says which payout it was.
   */
  async #understand(
    account: string,
    asset: Asset,
    event: ContractEvent,
    source: EventSource,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<Movement[] | null> {
    if (event.contractId !== asset.contract) return [];
    const decoded = decodeTokenEvent(event.topics, event.data);
    if (!decoded.ok) {
      const { id: eventId, ledger, txHash } = event;
      const nothing = { from: null, to: account, amount: 0n, muxedId: null, spentNonces: null };
      return [{ eventId, ledger, txHash, direction: 'in', type: decoded.reason, ...nothing }];
    }
    let spentNonces: bigint[] | null = null;
    if (decoded.event.from === account) {
      spentNonces = await this.#spentNonces(account, event, source, deadline, signal);
      if (!spentNonces) return null;
    }
    return movements(account, { ...event, ...decoded.event, spentNonces });
  }

  async #spentNonces(
    account: string,
    event: ContractEvent,
    source: EventSource,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<bigint[] | null> {
    // (One transaction can pay out of several pools.)
    const key = `${account}/${event.txHash}`;
    const known = this.#nonces.get(key);
    if (known && Date.now() - known.at < NONCES_KNOWN_MS) return known.nonces;
    let nonces: bigint[] | null;
    for (;;) {
      nonces = await source.spentNonces(event.txHash, event.ledger, account, signal);
      // (Events can be there a little before their transactions.)
      if (nonces || Date.now() >= deadline) break;
      await sleep(200, signal);
    }
    nonces ??=
      (await this.#o.archive
        ?.spentNonces(event.txHash, event.ledger, account, signal)
        .catch(() => null)) ?? null;
    if (!nonces) return null;
    for (const oldest of this.#nonces.keys()) {
      if (this.#nonces.size < 5_000) break;
      this.#nonces.delete(oldest);
    }
    this.#nonces.set(key, { at: Date.now(), nonces });
    return nonces;
  }

  /** Why a balance of this ledger is too old to prove anything, if it is. */
  async #staleness(tenantId: string, ledger: number, signal?: AbortSignal): Promise<string | null> {
    const { ledgerSeq } = await getCursor(this.#o.db, tenantId, 'main');
    if (ledger < ledgerSeq - MAX_APART) {
      return `the RPC is at ledger ${ledger}, ${ledgerSeq - ledger} behind ingestion`;
    }
    const tip = closeTime((await this.#o.rpc.getHealth(signal)).latestLedgerCloseTime);
    if (!tip) return 'the RPC does not say when its latest ledger closed';
    const age = Date.now() - tip.getTime();
    return age > MAX_AGE_MS
      ? `the latest ledger of the RPC closed ${Math.round(age / 1_000)} seconds ago`
      : null;
  }

  /** Bad news is news, however old. */
  async #fits(asset: Asset, reading: { ledger: number; amount: bigint }): Promise<boolean> {
    const total = await ledgerTotalAt(this.#o.db, asset.tenantId, asset.id, reading.ledger);
    return total === reading.amount;
  }

  /** Waits until a ledger is ingested. Returns how many ledgers are still missing. */
  async #waitFor(tenantId: string, ledger: number, signal?: AbortSignal): Promise<number> {
    const deadline = Date.now() + (this.#o.catchUpMs ?? 30_000);
    for (;;) {
      const { ledgerSeq } = await getCursor(this.#o.db, tenantId, 'main');
      const behind = Math.max(0, ledger - ledgerSeq);
      if (behind === 0 || Date.now() >= deadline) return behind;
      await sleep(100, signal);
    }
  }
}
