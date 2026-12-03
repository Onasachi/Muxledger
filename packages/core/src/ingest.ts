import { isAfter } from '@muxledger/stellar';
import { listAssets } from './assets.js';
import {
  advanceCursor,
  assertPlausible,
  bookEvent,
  getCursor,
  type PoolEvent,
  prepareBooking,
  recordIgnored,
} from './chain.js';
import type { Database } from './db.js';
import { getTenant, pooled } from './tenants.js';

export interface IngestBatch {
  from: string;
  to: string;
  ledger: number;
  latestLedger: number;
  latestClosedAt?: Date | null;
  /** What was looked for. */
  tokens: string[];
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
      // One statement would do as well, but a batch that was read with an old answer is
      // refused below.
      const { cursor } = await getCursor(db, tenantId, 'main');
      const tenant = pooled(await getTenant(db, tenantId));
      const assets = await listAssets(db, tenantId);
      // Disabled assets are followed too: their money is still in the pool.
      return { account: tenant.account, tokens: assets.map((a) => a.contract), cursor };
    },

    async commit(batch: IngestBatch): Promise<boolean> {
      const counts: Record<string, number> = {};
      const committed = await db
        .tx(async (tx) => {
          for (const key of Object.keys(counts)) delete counts[key];
          assertWithin(batch);
          await assertPlausible(tx, tenantId, batch);
          // First, so that a lost race costs nothing. From here on no asset can be added.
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

          const assets = new Map((await listAssets(tx, tenantId)).map((a) => [a.contract, a]));
          // Nobody looked for what was added meanwhile. Its events would be passed over.
          const looked = new Set(batch.tokens);
          if ([...assets.keys()].some((contract) => !looked.has(contract))) throw new StaleBatch();
          if (batch.events.length === 0) return true;

          const tenant = await getTenant(tx, tenantId);
          const events = batch.events.filter((e) => assets.has(e.token));
          const prepared = await prepareBooking(tx, tenant, assets, events);
          for (const event of events) {
            for (const booking of await bookEvent(
              tx,
              tenant,
              assets.get(event.token)!,
              event,
              prepared,
            )) {
              counts[booking] = (counts[booking] ?? 0) + 1;
            }
          }
          return true;
        })
        .catch((error: unknown) => {
          if (error instanceof StaleBatch) return false;
          throw error;
        });
      if (committed) onBooked?.(counts);
      return committed;
    },
  };
}

/**
 * Events lie between the cursors of their batch, and cursors go forward. An event from the
 * future would be in balances already, and in no comparison with the chain.
 */
function assertWithin(batch: IngestBatch): void {
  if (isAfter(batch.from, batch.to)) {
    throw new Error(`the RPC went back from ${batch.from} to ${batch.to}`);
  }
  const stray = batch.events.find((e) => !isAfter(e.id, batch.from) || isAfter(e.id, batch.to));
  if (stray) {
    throw new Error(`the RPC served event ${stray.id} between ${batch.from} and ${batch.to}`);
  }
}

/** Undoes the progress of a batch that has to be read again. */
class StaleBatch extends Error {}

/** Records incoming events of tokens that are not allow-listed. Books nothing. */
export function unlistedSink(db: Database, tenantId: string) {
  return {
    async target() {
      const tenant = pooled(await getTenant(db, tenantId));
      const { cursor } = await getCursor(db, tenantId, 'unlisted');
      return { account: tenant.account, tokens: [], cursor };
    },

    async commit(batch: IngestBatch): Promise<boolean> {
      return db.tx(async (tx) => {
        assertWithin(batch);
        await assertPlausible(tx, tenantId, batch);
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
        await recordIgnored(
          tx,
          tenantId,
          batch.events.filter((e) => !listed.has(e.token)),
        );
        return true;
      });
    },
  };
}
