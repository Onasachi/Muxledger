import type { Asset } from './assets.js';
import type { Database, Queryable } from './db.js';
import { type AssetTotals, assetTotals } from './ledger.js';
import { raiseAlert } from './tenants.js';

/**
 * What the pool should hold on-chain as of a ledger, according to the books.
 *
 * Every movement on the chain is booked against `world` and stamped with its ledger, so
 * the books can be evaluated at the exact ledger a balance was read at. That removes
 * the race a comparison of "now" with "now" would have: there is no in-flight term to
 * estimate, only ledgers that were ingested and ledgers that were not.
 */
export async function ledgerTotalAt(
  db: Queryable,
  tenantId: string,
  assetId: string,
  ledgerSeq: number,
): Promise<bigint> {
  // Current balance minus what came after, so the cost depends on how recent the
  // ledger is and not on how long the history is.
  const { rows } = await db.query<{ total: string }>(
    `SELECT -(a.balance - COALESCE(
              (SELECT sum(e.amount) FROM ledger_entries e
                WHERE e.account_id = a.id AND e.ledger_seq > $3), 0)) AS total
       FROM ledger_accounts a
      WHERE a.tenant_id = $1 AND a.asset_id = $2 AND a.kind = 'world'`,
    [tenantId, assetId, ledgerSeq],
  );
  return BigInt(rows[0]?.total ?? '0');
}

/** Differences between the books and themselves. Should always be empty. */
export async function internalErrors(
  db: Queryable,
  tenantId: string,
  assetId: string,
  totals: AssetTotals,
): Promise<string[]> {
  const errors: string[] = [];
  const sum = totals.customers + totals.suspense + totals.fees + totals.world;
  if (sum !== 0n) errors.push(`account balances sum to ${sum}, not zero`);

  const { rows } = await db.query<{ held: string }>(
    `SELECT COALESCE(sum(amount + fee), 0) AS held FROM withdrawals
      WHERE tenant_id = $1 AND asset_id = $2 AND status IN ('pending','submitted')`,
    [tenantId, assetId],
  );
  const open = BigInt(rows[0]!.held);
  if (open !== totals.held) errors.push(`holds are ${totals.held}, open withdrawals ${open}`);
  return errors;
}

export interface Reconciliation {
  id: string;
  assetId: string;
  asset: string;
  ledgerSeq: number;
  onChain: bigint;
  ledgerTotal: bigint;
  difference: bigint;
  status: 'ok' | 'mismatch';
  detail: Record<string, unknown>;
  createdAt: Date;
}

/**
 * Stores a comparison. A new or changed mismatch raises an alert; one that simply
 * persists does not raise it again on every run.
 */
export async function recordReconciliation(
  db: Database,
  asset: Asset,
  reading: { ledgerSeq: number; onChain: bigint; detail?: Record<string, unknown> },
): Promise<Reconciliation> {
  return db.tx(async (tx) => {
    // One snapshot for all reads below: the books must be looked at at one instant.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const totals = await assetTotals(tx, asset.tenantId, asset.id);
    const total = await ledgerTotalAt(tx, asset.tenantId, asset.id, reading.ledgerSeq);
    const errors = await internalErrors(tx, asset.tenantId, asset.id, totals);
    const status = reading.onChain === total && errors.length === 0 ? 'ok' : 'mismatch';
    const previous = (await latestReconciliations(tx, asset.tenantId, asset.id))[0];

    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO reconciliations
         (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        asset.tenantId,
        asset.id,
        reading.ledgerSeq,
        reading.onChain.toString(),
        total.toString(),
        status,
        JSON.stringify({
          customers: totals.customers.toString(),
          suspense: totals.suspense.toString(),
          fees: totals.fees.toString(),
          held: totals.held.toString(),
          ...(errors.length > 0 && { errors }),
          ...reading.detail,
        }),
      ],
    );
    const current = (await latestReconciliations(tx, asset.tenantId, asset.id))[0]!;

    const isNews =
      status === 'mismatch' &&
      (previous?.status !== 'mismatch' || previous.difference !== current.difference);
    if (isNews) {
      await raiseAlert(tx, asset.tenantId, {
        type: 'reconciliation.mismatch',
        reason: `reconciliation mismatch of ${current.difference} ${asset.code}`,
        data: {
          reconciliation_id: rows[0]!.id,
          asset: asset.code,
          asset_contract: asset.contract,
          on_chain: reading.onChain.toString(),
          ledger_total: total.toString(),
          difference: current.difference.toString(),
          ledger: reading.ledgerSeq,
          ...(errors.length > 0 && { errors }),
        },
      });
    }
    return current;
  });
}

/**
 * Asks the reconciler, wherever it runs, to look at a tenant soon. `unlessSince` is for
 * callers that ask again and again: not if this asset was looked at just now.
 */
export async function requestReconciliation(
  db: Queryable,
  tenantId: string,
  options: { unlessSince?: { assetId: string; seconds: number } } = {},
): Promise<void> {
  const { assetId = null, seconds = 0 } = options.unlessSince ?? {};
  await db.query(
    `SELECT pg_notify('muxledger_reconcile', $1)
      WHERE NOT EXISTS (
        SELECT 1 FROM reconciliations
         WHERE tenant_id = $1::uuid AND asset_id = $2::uuid
           AND created_at > now() - make_interval(secs => $3))`,
    [tenantId, assetId, seconds],
  );
}

/** The latest result per asset. */
export async function latestReconciliations(
  db: Queryable,
  tenantId: string,
  assetId?: string,
): Promise<Reconciliation[]> {
  const { rows } = await db.query<ReconciliationRow>(
    `SELECT DISTINCT ON (s.code, r.asset_id) ${COLUMNS}
       FROM reconciliations r JOIN assets s ON s.id = r.asset_id
      WHERE r.tenant_id = $1 AND ($2::uuid IS NULL OR r.asset_id = $2)
      ORDER BY s.code, r.asset_id, r.id DESC`,
    [tenantId, assetId ?? null],
  );
  return rows.map(fromRow);
}

export async function reconciliationHistory(
  db: Queryable,
  tenantId: string,
  params: { limit: number; assetId?: string; onlyMismatches?: boolean },
): Promise<Reconciliation[]> {
  const { rows } = await db.query<ReconciliationRow>(
    `SELECT ${COLUMNS} FROM reconciliations r JOIN assets s ON s.id = r.asset_id
      WHERE r.tenant_id = $1 AND ($2::uuid IS NULL OR r.asset_id = $2)
        AND (NOT $3 OR r.status = 'mismatch')
      ORDER BY r.id DESC LIMIT $4`,
    [tenantId, params.assetId ?? null, params.onlyMismatches ?? false, params.limit],
  );
  return rows.map(fromRow);
}

const COLUMNS = `r.id, r.asset_id, s.code, r.ledger_seq, r.on_chain, r.ledger_total, r.difference,
                 r.status, r.detail, r.created_at`;

interface ReconciliationRow {
  id: string;
  asset_id: string;
  code: string;
  ledger_seq: string;
  on_chain: string;
  ledger_total: string;
  difference: string;
  status: 'ok' | 'mismatch';
  detail: Record<string, unknown>;
  created_at: Date;
}

const fromRow = (r: ReconciliationRow): Reconciliation => ({
  id: r.id,
  assetId: r.asset_id,
  asset: r.code,
  ledgerSeq: Number(r.ledger_seq),
  onChain: BigInt(r.on_chain),
  ledgerTotal: BigInt(r.ledger_total),
  difference: BigInt(r.difference),
  status: r.status,
  detail: r.detail,
  createdAt: r.created_at,
});
