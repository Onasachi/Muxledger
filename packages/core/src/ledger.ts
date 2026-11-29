import type { Queryable, Tx } from './db.js';
import { uuid } from './ids.js';

export type AccountKind = 'customer' | 'suspense' | 'fees' | 'world';

export type EntryReason =
  | 'deposit'
  | 'withdrawal'
  | 'transfer'
  | 'fee'
  | 'assignment'
  | 'outflow'
  | 'opening'
  | 'adjust'
  | 'void'
  | 'repayment';

export interface AccountRef {
  tenantId: string;
  assetId: string;
  kind: AccountKind;
  customerId?: string;
}

/** Finds an account, creating it on first use. */
export async function accountId(tx: Tx, ref: AccountRef): Promise<string> {
  const key = [ref.tenantId, ref.assetId, ref.kind, ref.customerId ?? null];
  // Not IS NOT DISTINCT FROM, which no index answers: it would read the accounts of all
  // customers to find one.
  const owner = ref.customerId ? 'customer_id = $4' : 'customer_id IS NULL AND $4::uuid IS NULL';
  const find = async () =>
    (
      await tx.query<{ id: string }>(
        `SELECT id FROM ledger_accounts
          WHERE tenant_id = $1 AND asset_id = $2 AND kind = $3 AND ${owner}`,
        key,
      )
    ).rows[0]?.id;

  const existing = await find();
  if (existing) return existing;
  await tx.query(
    `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind, customer_id)
     VALUES ($5, $1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [...key, uuid()],
  );
  return (await find())!;
}

/** Accounts of several customers at once, creating those that are missing. */
export async function customerAccounts(
  tx: Tx,
  tenantId: string,
  assetId: string,
  customerIds: string[],
): Promise<Map<string, string>> {
  const read = async () => {
    const { rows } = await tx.query<{ id: string; customer_id: string }>(
      `SELECT id, customer_id FROM ledger_accounts
        WHERE tenant_id = $1 AND asset_id = $2 AND kind = 'customer' AND customer_id = ANY($3)`,
      [tenantId, assetId, customerIds],
    );
    return new Map(rows.map((r) => [r.customer_id, r.id]));
  };
  const known = await read();
  // In order, so that two who create the same ones do not wait for each other.
  const missing = customerIds.filter((id) => !known.has(id)).sort();
  if (missing.length === 0) return known;
  await tx.query(
    `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind, customer_id)
     SELECT a.id, $1, $2, 'customer', a.customer
       FROM unnest($3::uuid[], $4::uuid[]) WITH ORDINALITY AS a (id, customer, place)
      ORDER BY a.place
     ON CONFLICT DO NOTHING`,
    [tenantId, assetId, missing.map(() => uuid()), missing],
  );
  return read();
}

export interface Leg {
  account: string;
  /** Signed. The legs of a transaction sum to zero. */
  amount: bigint;
}

export interface Posting {
  tenantId: string;
  reason: EntryReason;
  legs: Leg[];
  refType?: string;
  refId?: string;
  /** Set for, and only for, movements on the chain. */
  ledgerSeq?: number;
  note?: string;
  txnId?: string;
}

/**
 * Posts one balanced transaction. This is the only way money moves in MuxLedger; the
 * database rejects it at commit if the legs do not sum to zero.
 */
export async function post(tx: Tx, posting: Posting): Promise<string> {
  const sum = posting.legs.reduce((total, leg) => total + leg.amount, 0n);
  if (sum !== 0n) throw new Error(`unbalanced posting: legs sum to ${sum}`);

  const txnId = posting.txnId ?? uuid();
  // Inserting in account order means concurrent postings lock accounts in the same
  // order, which is what keeps them from deadlocking.
  const legs = [...posting.legs].sort((a, b) => (a.account < b.account ? -1 : 1));
  await tx.query(
    `INSERT INTO ledger_entries
       (tenant_id, txn_id, account_id, amount, balance_after, reason, ref_type, ref_id,
        ledger_seq, note)
     SELECT $1, $2, leg.account, leg.amount, 0, $5, $6, $7, $8, $9
       FROM unnest($3::uuid[], $4::numeric[]) WITH ORDINALITY AS leg (account, amount, place)
      ORDER BY leg.place`,
    [
      posting.tenantId,
      txnId,
      legs.map((leg) => leg.account),
      legs.map((leg) => leg.amount.toString()),
      posting.reason,
      posting.refType ?? null,
      posting.refId ?? null,
      posting.ledgerSeq ?? null,
      posting.note ?? null,
    ],
  );
  return txnId;
}

/** Locks an account and returns what can be spent from it. */
export async function lockAvailable(tx: Tx, account: string): Promise<bigint> {
  const { rows } = await tx.query<{ available: string }>(
    'SELECT balance - held AS available FROM ledger_accounts WHERE id = $1 FOR NO KEY UPDATE',
    [account],
  );
  return BigInt(rows[0]!.available);
}

// ---------------------------------------------------------------- reads

export interface Balance {
  assetId: string;
  asset: string;
  issuer: string | null;
  contract: string;
  decimals: number;
  balance: bigint;
  held: bigint;
  available: bigint;
}

/** Balances of a customer in every asset they ever held, and every enabled one. */
export async function customerBalances(
  db: Queryable,
  tenantId: string,
  customerId: string,
): Promise<Balance[]> {
  const { rows } = await db.query<{
    asset_id: string;
    code: string;
    issuer: string | null;
    contract_c: string;
    decimals: number;
    balance: string;
    held: string;
  }>(
    `SELECT s.id AS asset_id, s.code, s.issuer, s.contract_c, s.decimals,
            COALESCE(a.balance, 0) AS balance, COALESCE(a.held, 0) AS held
       FROM assets s
       LEFT JOIN ledger_accounts a
         ON a.tenant_id = s.tenant_id AND a.asset_id = s.id
        AND a.kind = 'customer' AND a.customer_id = $2
      WHERE s.tenant_id = $1 AND (s.enabled OR a.id IS NOT NULL)
      ORDER BY s.code, s.id`,
    [tenantId, customerId],
  );
  return rows.map((r) => {
    const [balance, held] = [BigInt(r.balance), BigInt(r.held)];
    return {
      assetId: r.asset_id,
      asset: r.code,
      issuer: r.issuer,
      contract: r.contract_c,
      decimals: r.decimals,
      balance,
      held,
      available: balance - held,
    };
  });
}

export interface Entry {
  id: string;
  txnId: string;
  asset: string;
  amount: bigint;
  balanceAfter: bigint;
  reason: EntryReason;
  refType: string | null;
  refId: string | null;
  ledgerSeq: number | null;
  createdAt: Date;
}

/** A customer's entries, newest first. */
export async function customerEntries(
  db: Queryable,
  tenantId: string,
  customerId: string,
  params: { limit: number; before?: string; assetId?: string },
): Promise<Entry[]> {
  const { rows } = await db.query<{
    id: string;
    txn_id: string;
    code: string;
    amount: string;
    balance_after: string;
    reason: EntryReason;
    ref_type: string | null;
    ref_id: string | null;
    ledger_seq: string | null;
    created_at: Date;
  }>(
    `SELECT e.id, e.txn_id, s.code, e.amount, e.balance_after, e.reason, e.ref_type, e.ref_id,
            e.ledger_seq, e.created_at
       FROM ledger_entries e
       JOIN ledger_accounts a ON a.id = e.account_id
       JOIN assets s ON s.id = a.asset_id
      WHERE a.tenant_id = $1 AND a.customer_id = $2
        AND ($3::uuid IS NULL OR a.asset_id = $3)
        AND ($4::bigint IS NULL OR e.id < $4)
      ORDER BY e.id DESC LIMIT $5`,
    [tenantId, customerId, params.assetId ?? null, params.before ?? null, params.limit],
  );
  return rows.map((r) => ({
    id: r.id,
    txnId: r.txn_id,
    asset: r.code,
    amount: BigInt(r.amount),
    balanceAfter: BigInt(r.balance_after),
    reason: r.reason,
    refType: r.ref_type,
    refId: r.ref_id,
    ledgerSeq: r.ledger_seq === null ? null : Number(r.ledger_seq),
    createdAt: r.created_at,
  }));
}

export interface AssetTotals {
  customers: bigint;
  suspense: bigint;
  fees: bigint;
  world: bigint;
  held: bigint;
}

/** Sums of cached balances by account kind. `world` is minus the sum of the others. */
export async function assetTotals(
  db: Queryable,
  tenantId: string,
  assetId: string,
): Promise<AssetTotals> {
  const { rows } = await db.query<{ kind: AccountKind; balance: string; held: string }>(
    `SELECT kind, sum(balance) AS balance, sum(held) AS held
       FROM ledger_accounts WHERE tenant_id = $1 AND asset_id = $2 GROUP BY kind`,
    [tenantId, assetId],
  );
  const of = (kind: AccountKind) => rows.find((r) => r.kind === kind);
  const balance = (kind: AccountKind) => BigInt(of(kind)?.balance ?? '0');
  return {
    customers: balance('customer'),
    suspense: balance('suspense'),
    fees: balance('fees'),
    world: balance('world'),
    held: BigInt(of('customer')?.held ?? '0'),
  };
}
