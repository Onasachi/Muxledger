import { listAssets } from './assets.js';
import {
  advanceCursor,
  assertPlausible,
  bookEvent,
  countUnlisted,
  getCursor,
  type PoolEvent,
} from './chain.js';
import type { Database } from './db.js';
import { getTenant } from './tenants.js';

export interface IngestBatch {
  from: string;
  to: string;
  ledger: number;
  latestLedger: number;
  latestClosedAt?: Date | null;
  events: PoolEvent[];
}

/**
 * Books a tenant's events. Plugs into the sink interface of `@muxledger/ingestor`,
 * which is deliberately unaware of this package.
 */
export function ledgerSink(
  db: Database,
  tenantId: string,
  onBooked?: (bookings: Record<string, number>) => void,
) {
  return {
    async target() {
      const tenant = await getTenant(db, tenantId);
      const assets = await listAssets(db, tenantId);
      const { cursor } = await getCursor(db, tenantId, 'main');
      // Disabled assets are followed too: their money is still in the pool.
      return { account: tenant.account, tokens: assets.map((a) => a.contract), cursor };
    },

    async commit(batch: IngestBatch): Promise<boolean> {
      const counts: Record<string, number> = {};
      const committed = await db.tx(async (tx) => {
        for (const key of Object.keys(counts)) delete counts[key];
        await assertPlausible(tx, tenantId, batch);
        // First, so that a lost race costs nothing.
        const moved = await advanceCursor(tx, {
          tenantId,
          stream: 'main',
          from: batch.from,
          to: batch.to,
          ledgerSeq: batch.ledger,
          latestLedger: batch.latestLedger,
          latestClosedAt: batch.latestClosedAt ?? null,
        });
        if (!moved) return false;
        if (batch.events.length === 0) return true;

        const tenant = await getTenant(tx, tenantId);
        const assets = new Map((await listAssets(tx, tenantId)).map((a) => [a.contract, a]));
        for (const event of batch.events) {
          const asset = assets.get(event.token);
          if (!asset) continue;
          for (const booking of await bookEvent(tx, tenant, asset, event)) {
            counts[booking] = (counts[booking] ?? 0) + 1;
          }
        }
        return true;
      });
      if (committed) onBooked?.(counts);
      return committed;
    },
  };
}

/** Counts incoming tokens that are not allow-listed. Best effort, books nothing. */
export function unlistedSink(db: Database, tenantId: string) {
  return {
    async target() {
      const tenant = await getTenant(db, tenantId);
      const { cursor } = await getCursor(db, tenantId, 'unlisted');
      return { account: tenant.account, tokens: [], cursor };
    },

    async commit(batch: IngestBatch): Promise<boolean> {
      return db.tx(async (tx) => {
        const moved = await advanceCursor(tx, {
          tenantId,
          stream: 'unlisted',
          from: batch.from,
          to: batch.to,
          ledgerSeq: batch.ledger,
          latestLedger: batch.latestLedger,
        });
        if (!moved) return false;
        const listed = new Set((await listAssets(tx, tenantId)).map((a) => a.contract));
        for (const event of batch.events) {
          if (!listed.has(event.token)) await countUnlisted(tx, tenantId, event);
        }
        return true;
      });
    },
  };
}
