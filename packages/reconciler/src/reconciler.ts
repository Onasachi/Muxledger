import {
  type Asset,
  type Database,
  getCursor,
  getTenant,
  ledgerTotalAt,
  listAssets,
  listTenants,
  parseReconciliationRequest,
  type Reconciliation,
  recordReconciliation,
} from '@muxledger/core';
import { Alarm, closeTime, type RpcClient, readTokenBalance, sleep } from '@muxledger/stellar';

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
  /** Time between full runs. */
  intervalMs?: number;
  /** How long to wait for ingestion to reach the ledger a balance was read at. */
  catchUpMs?: number;
  /** Tenants looked at at the same time. */
  concurrency?: number;
  onResult?: (result: ReconcileResult, asset: Asset) => void;
}

export type ReconcileResult =
  | Reconciliation
  /** Ingestion has not reached the ledger of the balance yet. */
  | { status: 'lagging'; behind: number }
  /** The RPC serves an old balance. That it fits the books says nothing about now. */
  | { status: 'stale'; reason: string };

/** A chain that has not moved for so long is an RPC that is stuck. */
const MAX_AGE_MS = 120_000;
/** Ledgers that two healthy RPCs can be apart. */
const MAX_APART = 60;

/** Requests that arrive this close together are answered by one look. */
const GATHER_MS = 200;

/**
 * Compares what the pool holds on-chain with what the books say it should hold, both
 * as of the same ledger.
 *
 * Payouts wait for it: none is signed before the books were proven at or after the
 * ledger at which it was requested.
 */
export class Reconciler {
  readonly #o: ReconcilerOptions;
  readonly #concurrency: number;

  constructor(options: ReconcilerOptions) {
    this.#o = options;
    this.#concurrency = options.concurrency ?? 8;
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
          for (const tenant of await listTenants(db)) ask(tenant.id, null);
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
      }
    }
    return results;
  }

  async reconcileAsset(
    asset: Asset,
    options: { forTheRecord?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<ReconcileResult> {
    const { db, rpc, networkPassphrase, logger } = this.#o;
    const tenant = await getTenant(db, asset.tenantId);
    const reading = await readTokenBalance(rpc, asset.contract, tenant.account, networkPassphrase);

    // The books can only be judged at a ledger they have reached.
    const behind = await this.#waitFor(tenant.id, reading.ledger, options.signal);
    const stale = await this.#staleness(tenant.id, reading.ledger, options.signal);
    let result: ReconcileResult;
    if (behind > 0 || reading.ledger < asset.openingLedger) {
      result = { status: 'lagging', behind };
      logger.warn({ tenant: tenant.id, behind }, 'ingestion is behind; not reconciling');
    } else if (stale && (await this.#fits(asset, reading))) {
      result = { status: 'stale', reason: stale };
      logger.error({ tenant: tenant.id, asset: asset.code, stale }, 'cannot reconcile');
    } else {
      result = await recordReconciliation(
        db,
        asset,
        {
          ledgerSeq: reading.ledger,
          onChain: reading.amount,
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
      };
      if (result.status === 'ok') logger.info(log, 'reconciled');
      else logger.error(log, 'RECONCILIATION MISMATCH');
    }
    this.#o.onResult?.(result, asset);
    return result;
  }

  /** Why a balance of this ledger is too old to prove anything, if it is. */
  async #staleness(tenantId: string, ledger: number, signal?: AbortSignal): Promise<string | null> {
    const { ledgerSeq } = await getCursor(this.#o.db, tenantId, 'main');
    if (ledger < ledgerSeq - MAX_APART) {
      return `the RPC is at ledger ${ledger}, ${ledgerSeq - ledger} behind ingestion`;
    }
    const tip = closeTime((await this.#o.rpc.getHealth(signal)).latestLedgerCloseTime);
    const age = tip === null ? 0 : Date.now() - tip.getTime();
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
