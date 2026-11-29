import type { Asset } from './assets.js';
import type { Database, Queryable, Tx } from './db.js';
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
 * Judges the books against a balance read from the chain. A new or changed mismatch raises
 * an alert; one that simply persists does not raise it again on every run.
 *
 * `forTheRecord` is the full check, and leaves a row in the history. Without it only the
 * question a payout asks is answered, which does not become slower with the number of
 * customers: do the books equal the chain? Good news is then remembered as the latest
 * proof, and bad news gets the full treatment.
 */
export async function recordReconciliation(
  db: Database,
  asset: Asset,
  reading: { ledgerSeq: number; onChain: bigint; detail?: Record<string, unknown> },
  options: { forTheRecord?: boolean } = {},
): Promise<Reconciliation> {
  const { tenantId, id: assetId } = asset;
  return db.tx(async (tx) => {
    // One snapshot for all reads below: the books must be looked at at one instant.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const total = await ledgerTotalAt(tx, tenantId, assetId, reading.ledgerSeq);
    const previous = (await latestReconciliations(tx, tenantId, assetId))[0];
    const equal = reading.onChain === total;

    if (equal && previous?.status === 'ok' && !(options.forTheRecord ?? true)) {
      await recordProof(tx, asset, reading);
      return {
        ...previous,
        ledgerSeq: reading.ledgerSeq,
        onChain: reading.onChain,
        ledgerTotal: total,
        createdAt: new Date(),
      };
    }

    const totals = await assetTotals(tx, tenantId, assetId);
    const errors = await internalErrors(tx, tenantId, assetId, totals);
    const status = equal && errors.length === 0 ? 'ok' : 'mismatch';
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO reconciliations
         (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        tenantId,
        assetId,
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
    if (status === 'ok') await recordProof(tx, asset, reading);
    const current = (await latestReconciliations(tx, tenantId, assetId))[0]!;

    const isNews =
      status === 'mismatch' &&
      (previous?.status !== 'mismatch' || previous.difference !== current.difference);
    if (isNews) {
      await raiseAlert(tx, tenantId, {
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

/** Payouts that were requested up to this ledger may be signed. */
async function recordProof(
  tx: Tx,
  asset: Asset,
  reading: { ledgerSeq: number; onChain: bigint },
): Promise<void> {
  await tx.query(
    `INSERT INTO books_proofs (tenant_id, asset_id, ledger_seq, balance) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, asset_id) DO UPDATE
        SET ledger_seq = EXCLUDED.ledger_seq, balance = EXCLUDED.balance, proven_at = now()
      WHERE books_proofs.ledger_seq < EXCLUDED.ledger_seq`,
    [asset.tenantId, asset.id, reading.ledgerSeq, reading.onChain.toString()],
  );
  await tx.query(`SELECT pg_notify('muxledger_withdrawals', '')`);
}

export interface ReconciliationRequest {
  tenantId: string;
  /** Null for all of them. */
  assetId: string | null;
}

/** Asks the reconciler, wherever it runs, to look soon. Asking again and again is fine. */
export async function requestReconciliation(
  db: Queryable,
  tenantId: string,
  assetId?: string,
): Promise<void> {
  await db.query(`SELECT pg_notify('muxledger_reconcile', $1)`, [
    assetId ? `${tenantId}/${assetId}` : tenantId,
  ]);
}

export function parseReconciliationRequest(payload: string): ReconciliationRequest {
  const [tenantId, assetId] = payload.split('/');
  return { tenantId: tenantId!, assetId: assetId ?? null };
}

/** The latest result per asset. */
export async function latestReconciliations(
  db: Queryable,
  tenantId: string,
  assetId?: string,
): Promise<Reconciliation[]> {
  const { rows } = await db.query<ReconciliationRow & { proven: boolean }>(
    `SELECT id, asset_id, code, status, detail,
            CASE WHEN proven THEN proof_seq ELSE ledger_seq END AS ledger_seq,
            CASE WHEN proven THEN balance ELSE on_chain END AS on_chain,
            CASE WHEN proven THEN balance ELSE ledger_total END AS ledger_total,
            CASE WHEN proven THEN 0 ELSE difference END AS difference,
            CASE WHEN proven THEN proven_at ELSE created_at END AS created_at
       FROM (
         SELECT DISTINCT ON (s.code, r.asset_id) ${COLUMNS}, p.ledger_seq AS proof_seq,
                p.balance, p.proven_at,
                -- A proof since the last "ok" says the same about a later ledger.
                COALESCE(r.status = 'ok' AND p.ledger_seq > r.ledger_seq, false) AS proven
           FROM reconciliations r
           JOIN assets s ON s.id = r.asset_id
           LEFT JOIN books_proofs p ON p.tenant_id = r.tenant_id AND p.asset_id = r.asset_id
          WHERE r.tenant_id = $1 AND ($2::uuid IS NULL OR r.asset_id = $2)
          ORDER BY s.code, r.asset_id, r.id DESC
       ) latest
      ORDER BY code, asset_id`,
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
