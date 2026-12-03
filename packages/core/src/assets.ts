import { endOfLedgerCursor } from '@muxledger/stellar';
import { type Actor, audit } from './audit.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { accountId, post } from './ledger.js';
import { getTenant, hasPool } from './tenants.js';

export interface Asset {
  id: string;
  tenantId: string;
  contract: string;
  code: string;
  issuer: string | null;
  decimals: number;
  enabled: boolean;
  openingLedger: number;
}

interface AssetRow {
  id: string;
  tenant_id: string;
  contract_c: string;
  code: string;
  issuer: string | null;
  decimals: number;
  enabled: boolean;
  opening_ledger: string;
}

const COLUMNS = 'id, tenant_id, contract_c, code, issuer, decimals, enabled, opening_ledger';

const fromRow = (r: AssetRow): Asset => ({
  id: r.id,
  tenantId: r.tenant_id,
  contract: r.contract_c,
  code: r.code,
  issuer: r.issuer,
  decimals: r.decimals,
  enabled: r.enabled,
  openingLedger: Number(r.opening_ledger),
});

/**
 * Allow-lists a token.
 *
 * The pool may already hold some of it, so its balance at `openingLedger` is booked to
 * suspense as an opening balance, and only later events count. Ingestion is rewound to
 * that ledger because it was not looking for this token until now; events of other
 * tokens that it sees again are recognised as duplicates.
 */
export async function createAsset(
  tx: Tx,
  params: {
    tenantId: string;
    contract: string;
    code: string;
    issuer: string | null;
    decimals: number;
    openingBalance: bigint;
    openingLedger: number;
    actor?: Actor;
  },
): Promise<Asset> {
  const { tenantId } = params;
  const id = uuid();
  // Of a pooled account there are books to open, and ingestion that follows it. A business whose
  // customers hold their own accounts has neither: what they hold is in their accounts.
  const pool = hasPool(await getTenant(tx, tenantId));
  if (!pool && params.openingBalance !== 0n) {
    throw new LedgerError(
      'invalid_request',
      'its customers hold their own accounts: there is no pooled balance to open with',
    );
  }
  // Ingestion waits until the asset is there, or is done before.
  if (pool) {
    await tx.query(
      `SELECT 1 FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main' FOR UPDATE`,
      [tenantId],
    );
  }
  const { rows } = await tx.query<AssetRow>(
    `INSERT INTO assets (id, tenant_id, contract_c, code, issuer, decimals, opening_ledger)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
    [
      id,
      tenantId,
      params.contract,
      params.code,
      params.issuer,
      params.decimals,
      params.openingLedger,
    ],
  );

  if (pool) await openBooks(tx, id, params);
  await audit(tx, tenantId, {
    actor: params.actor ?? 'system',
    action: 'asset.added',
    target: id,
    detail: {
      code: params.code,
      contract: params.contract,
      opening_balance: params.openingBalance.toString(),
      opening_ledger: params.openingLedger,
    },
  });
  return fromRow(rows[0]!);
}

/** The books of an asset in a pooled account: what it holds from the start, and where it is read. */
async function openBooks(
  tx: Tx,
  assetId: string,
  params: { tenantId: string; contract: string; openingBalance: bigint; openingLedger: number },
): Promise<void> {
  const { tenantId } = params;
  const world = await accountId(tx, { tenantId, assetId, kind: 'world' });
  const suspense = await accountId(tx, { tenantId, assetId, kind: 'suspense' });
  if (params.openingBalance > 0n) {
    await post(tx, {
      tenantId,
      reason: 'opening',
      refType: 'asset',
      refId: assetId,
      ledgerSeq: params.openingLedger,
      legs: [
        { account: world, amount: -params.openingBalance },
        { account: suspense, amount: params.openingBalance },
      ],
    });
  }

  // The first asset also moves the cursor forward: nothing was being followed before,
  // so there is nothing to catch up on.
  await tx.query(
    `UPDATE ingest_cursor SET cursor = $2, ledger_seq = $3
      WHERE tenant_id = $1 AND stream = 'main'
        AND (ledger_seq > $3
             OR NOT EXISTS (SELECT 1 FROM assets WHERE tenant_id = $1 AND id <> $4))`,
    [tenantId, endOfLedgerCursor(params.openingLedger), params.openingLedger, assetId],
  );
  await tx.query('DELETE FROM unlisted_tokens WHERE tenant_id = $1 AND token_c = $2', [
    tenantId,
    params.contract,
  ]);
}

export async function listAssets(db: Queryable, tenantId: string): Promise<Asset[]> {
  const { rows } = await db.query<AssetRow>(
    `SELECT ${COLUMNS} FROM assets WHERE tenant_id = $1 ORDER BY code, id`,
    [tenantId],
  );
  return rows.map(fromRow);
}

/**
 * Finds an asset by ID, contract address, `CODE:ISSUER`, or code.
 *
 * Asset codes are not unique on Stellar (anyone can issue a "USDC"), so a code that
 * matches several allow-listed assets is refused rather than resolved by luck.
 */
export async function resolveAsset(db: Queryable, tenantId: string, ref: string): Promise<Asset> {
  const [code, issuer] = ref.split(':');
  const { rows } = await db.query<AssetRow>(
    `SELECT ${COLUMNS} FROM assets
      WHERE tenant_id = $1
        AND (contract_c = $2 OR id = $3 OR (code = $4 AND ($5::text IS NULL OR issuer = $5)))`,
    [tenantId, ref, isUuid(ref) ? ref : null, ref === 'native' ? 'XLM' : code, issuer ?? null],
  );
  if (rows.length === 0) throw new LedgerError('asset_not_found', `no such asset: ${ref}`);
  if (rows.length > 1) {
    throw new LedgerError('asset_ambiguous', `several assets match ${ref}; use CODE:ISSUER`);
  }
  return fromRow(rows[0]!);
}

/** A disabled asset neither moves between customers nor leaves. */
export function assertEnabled(asset: Asset): void {
  if (!asset.enabled) throw new LedgerError('asset_disabled', `${asset.code} is disabled`);
}

export async function setAssetEnabled(
  db: Queryable,
  tenantId: string,
  id: string,
  enabled: boolean,
  actor: Actor = 'system',
): Promise<void> {
  const { rowCount } = await db.query(
    'UPDATE assets SET enabled = $3 WHERE tenant_id = $1 AND id = $2 AND enabled <> $3',
    [tenantId, id, enabled],
  );
  if (!rowCount) return;
  await audit(db, tenantId, {
    actor,
    action: enabled ? 'asset.enabled' : 'asset.disabled',
    target: id,
  });
}
