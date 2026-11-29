import {
  type Asset,
  type Database,
  getCursor,
  getTenant,
  listAssets,
  listTenants,
  type Reconciliation,
  recordReconciliation,
} from '@muxledger/core';
import { Alarm, type RpcClient, readTokenBalance, sleep } from '@muxledger/stellar';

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
  onResult?: (result: ReconcileResult, asset: Asset) => void;
}

export type ReconcileResult = Reconciliation | { status: 'lagging'; behind: number };

/**
 * Compares what the pool holds on-chain with what the books say it should hold, both
 * as of the same ledger.
 */
export class Reconciler {
  readonly #o: ReconcilerOptions;

  constructor(options: ReconcilerOptions) {
    this.#o = options;
  }

  /** Runs on a schedule, and shortly after withdrawals settle. */
  async run(signal: AbortSignal): Promise<void> {
    const { db, logger, intervalMs = 300_000 } = this.#o;
    const settled = new Set<string>();
    const alarm = new Alarm();
    const listen = (channel: string) =>
      db.listen(
        channel,
        (tenantId) => {
          settled.add(tenantId);
          alarm.ring();
        },
        signal,
      );
    listen('muxledger_settled');
    listen('muxledger_reconcile');

    let next = 0;
    while (!signal.aborted) {
      try {
        if (Date.now() >= next) {
          next = Date.now() + intervalMs;
          settled.clear();
          for (const tenant of await listTenants(db)) await this.reconcileTenant(tenant.id);
        } else {
          const due = [...settled];
          settled.clear();
          for (const tenantId of due) await this.reconcileTenant(tenantId);
        }
      } catch (error) {
        logger.error({ err: error }, 'reconciliation failed');
      }
      await alarm.wait(Math.max(0, next - Date.now()), signal);
      // Let a burst of settlements arrive before looking.
      await sleep(1_000, signal).catch(() => {});
    }
  }

  async reconcileTenant(tenantId: string): Promise<ReconcileResult[]> {
    const results: ReconcileResult[] = [];
    for (const asset of await listAssets(this.#o.db, tenantId)) {
      try {
        results.push(await this.reconcileAsset(asset));
      } catch (error) {
        // One unreadable asset must not hide the state of the others.
        this.#o.logger.error(
          { err: error, asset: asset.code, tenant: tenantId },
          'cannot reconcile',
        );
      }
    }
    return results;
  }

  async reconcileAsset(asset: Asset): Promise<ReconcileResult> {
    const { db, rpc, networkPassphrase, logger } = this.#o;
    const tenant = await getTenant(db, asset.tenantId);
    const reading = await readTokenBalance(rpc, asset.contract, tenant.account, networkPassphrase);

    // The books can only be judged at a ledger they have reached.
    const behind = await this.#waitFor(tenant.id, reading.ledger);
    let result: ReconcileResult;
    if (behind > 0 || reading.ledger < asset.openingLedger) {
      result = { status: 'lagging', behind };
      logger.warn({ tenant: tenant.id, behind }, 'ingestion is behind; not reconciling');
    } else {
      result = await recordReconciliation(db, asset, {
        ledgerSeq: reading.ledger,
        onChain: reading.amount,
        detail: {
          authorized: reading.authorized,
          live_until_ledger: reading.liveUntilLedger,
        },
      });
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

  /** Waits until a ledger is ingested. Returns how many ledgers are still missing. */
  async #waitFor(tenantId: string, ledger: number): Promise<number> {
    const deadline = Date.now() + (this.#o.catchUpMs ?? 30_000);
    for (;;) {
      const { ledgerSeq } = await getCursor(this.#o.db, tenantId, 'main');
      const behind = Math.max(0, ledger - ledgerSeq);
      if (behind === 0 || Date.now() >= deadline) return behind;
      await sleep(250);
    }
  }
}
