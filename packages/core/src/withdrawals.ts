import { InvalidAddressError, parseAddress } from '@muxledger/stellar';
import { resolveAsset } from './assets.js';
import { getCustomer } from './customers.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { accountId, lockAvailable, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { getTenant } from './tenants.js';
import { insufficient } from './transfers.js';

export type WithdrawalStatus = 'pending' | 'submitted' | 'confirmed' | 'failed';

export interface Withdrawal {
  id: string;
  tenantId: string;
  customerId: string;
  externalRef: string;
  assetId: string;
  asset: string;
  token: string;
  issuer: string | null;
  accountId: string;
  destination: string;
  destinationBase: string;
  amount: bigint;
  fee: bigint;
  status: WithdrawalStatus;
  txHash: string | null;
  settledLedger: number | null;
  /** Where ingestion was when the payout was requested. */
  requestedLedger: number;
  errorCode: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface WithdrawalRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  external_ref: string;
  asset_id: string;
  code: string;
  contract_c: string;
  issuer: string | null;
  account_id: string;
  destination: string;
  destination_base: string;
  amount: string;
  fee: string;
  status: WithdrawalStatus;
  tx_hash: string | null;
  settled_ledger: string | null;
  requested_ledger: string;
  error_code: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `
  SELECT w.id, w.tenant_id, w.customer_id, c.external_ref, w.asset_id, s.code, s.contract_c,
         s.issuer, w.account_id, w.destination, w.destination_base, w.amount, w.fee, w.status,
         -- Until it is settled: of the transaction that was sent, if known.
         COALESCE(w.tx_hash, (SELECT a.tx_hash FROM withdrawal_attempts a
                               WHERE a.withdrawal_id = w.id AND a.state = 'live')) AS tx_hash,
         w.settled_ledger, w.requested_ledger, w.error_code, w.error, w.created_at, w.updated_at
    FROM withdrawals w
    JOIN customers c ON c.id = w.customer_id
    JOIN assets s ON s.id = w.asset_id`;

const fromRow = (r: WithdrawalRow): Withdrawal => ({
  id: r.id,
  tenantId: r.tenant_id,
  customerId: r.customer_id,
  externalRef: r.external_ref,
  assetId: r.asset_id,
  asset: r.code,
  token: r.contract_c,
  issuer: r.issuer,
  accountId: r.account_id,
  destination: r.destination,
  destinationBase: r.destination_base,
  amount: BigInt(r.amount),
  fee: BigInt(r.fee),
  status: r.status,
  txHash: r.tx_hash,
  settledLedger: r.settled_ledger === null ? null : Number(r.settled_ledger),
  requestedLedger: Number(r.requested_ledger),
  errorCode: r.error_code,
  error: r.error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

// ---------------------------------------------------------------- requesting

/** Checks the balance, places the hold and queues the payout, all or nothing. */
export async function requestWithdrawal(
  tx: Tx,
  tenantId: string,
  params: {
    customerId: string;
    asset: string;
    amount: bigint;
    /** Kept by the business on success. */
    fee?: bigint;
    destination: string;
    idempotencyKey: string;
  },
): Promise<Withdrawal> {
  const tenant = await getTenant(tx, tenantId);
  if (tenant.withdrawalsPausedAt) {
    throw new LedgerError('withdrawals_paused', 'withdrawals are paused', {
      reason: tenant.withdrawalsPausedReason,
    });
  }
  const asset = await resolveAsset(tx, tenantId, params.asset);
  const customer = await getCustomer(tx, tenantId, params.customerId);
  if (customer.status === 'disabled') {
    throw new LedgerError('customer_disabled', 'customer is disabled');
  }
  const destination = checkDestination(params.destination, tenant.account, asset.contract);

  const account = await accountId(tx, {
    tenantId,
    assetId: asset.id,
    kind: 'customer',
    customerId: customer.id,
  });
  const fee = params.fee ?? 0n;
  const available = await lockAvailable(tx, account);
  if (available < params.amount + fee) throw insufficient(available);

  const id = uuid();
  await tx.query(
    // The trigger on this table places the hold.
    `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                              destination_base, amount, fee, idem_key, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')`,
    [
      id,
      tenantId,
      customer.id,
      asset.id,
      account,
      params.destination,
      destination,
      params.amount.toString(),
      fee.toString(),
      params.idempotencyKey,
    ],
  );
  await tx.query(`SELECT pg_notify('muxledger_withdrawals', '')`);
  return getWithdrawal(tx, tenantId, id);
}

function checkDestination(destination: string, pool: string, token: string): string {
  let base: string;
  try {
    base = parseAddress(destination).base;
  } catch (error) {
    if (!(error instanceof InvalidAddressError)) throw error;
    throw new LedgerError('invalid_destination', 'destination must be a G, M, C or W address');
  }
  if (base === pool) {
    // Would cost a network fee to move money from the pool to itself.
    throw new LedgerError(
      'use_internal_transfer',
      'destination is this pool; use POST /v1/transfers to pay another customer',
    );
  }
  if (base === token) {
    throw new LedgerError('invalid_destination', 'destination is the token contract itself');
  }
  return base;
}

// ---------------------------------------------------------------- reading

export async function getWithdrawal(
  db: Queryable,
  tenantId: string,
  id: string,
): Promise<Withdrawal> {
  const { rows } = isUuid(id)
    ? await db.query<WithdrawalRow>(`${SELECT} WHERE w.tenant_id = $1 AND w.id = $2`, [
        tenantId,
        id,
      ])
    : { rows: [] };
  if (!rows[0]) throw new LedgerError('withdrawal_not_found', 'no such withdrawal');
  return fromRow(rows[0]);
}

export async function listWithdrawals(
  db: Queryable,
  tenantId: string,
  params: { limit: number; before?: string; status?: WithdrawalStatus; customerId?: string },
): Promise<Withdrawal[]> {
  const { rows } = await db.query<WithdrawalRow>(
    `${SELECT}
      WHERE w.tenant_id = $1
        AND ($2::uuid IS NULL OR w.id < $2)
        AND ($3::text IS NULL OR w.status = $3)
        AND ($4::uuid IS NULL OR w.customer_id = $4)
      ORDER BY w.id DESC LIMIT $5`,
    [
      tenantId,
      params.before && isUuid(params.before) ? params.before : null,
      params.status ?? null,
      params.customerId && isUuid(params.customerId) ? params.customerId : null,
      params.limit,
    ],
  );
  return rows.map(fromRow);
}

// ---------------------------------------------------------------- processing

/**
 * Leases open withdrawals that are due. Paused tenants are skipped, except for
 * withdrawals that already have a signature out: those must be followed to their end.
 */
export async function leaseWithdrawals(
  db: Queryable,
  params: { limit: number; leaseSeconds: number },
): Promise<Withdrawal[]> {
  const { rows } = await db.query<{ id: string; tenant_id: string }>(
    `UPDATE withdrawals w
        SET lease_until = now() + make_interval(secs => $2)
       FROM (
         SELECT x.id FROM withdrawals x JOIN tenants t ON t.id = x.tenant_id
          WHERE x.status IN ('pending','submitted')
            AND x.next_attempt_at <= now()
            AND (x.lease_until IS NULL OR x.lease_until < now())
            AND (x.status = 'submitted' OR t.withdrawals_paused_at IS NULL)
          ORDER BY x.next_attempt_at, x.id
          LIMIT $1
          FOR UPDATE OF x SKIP LOCKED
       ) due
      WHERE w.id = due.id
      RETURNING w.id, w.tenant_id`,
    [params.limit, params.leaseSeconds],
  );
  if (rows.length === 0) return [];
  const full = await db.query<WithdrawalRow>(`${SELECT} WHERE w.id = ANY($1) ORDER BY w.id`, [
    rows.map((r) => r.id),
  ]);
  return full.rows.map(fromRow);
}

/** Keeps a lease from running out while its holder is still working. */
export async function extendLease(db: Queryable, id: string, leaseSeconds: number): Promise<void> {
  await db.query(
    `UPDATE withdrawals SET lease_until = now() + make_interval(secs => $2)
      WHERE id = $1 AND lease_until IS NOT NULL`,
    [id, leaseSeconds],
  );
}

/** Gives a withdrawal back, to be looked at again after a delay. */
export async function releaseWithdrawal(
  db: Queryable,
  id: string,
  delaySeconds: number,
): Promise<void> {
  await db.query(
    `UPDATE withdrawals SET lease_until = NULL, next_attempt_at = now() + make_interval(secs => $2)
      WHERE id = $1`,
    [id, delaySeconds],
  );
}

/**
 * Whether the money for a payout has been shown to exist: the books equalled the chain at
 * or after the ledger that ingestion had reached when the payout was requested.
 */
export async function isBacked(db: Queryable, withdrawal: Withdrawal): Promise<boolean> {
  const { rows } = await db.query<{ proven: boolean }>(
    'SELECT books_proven($1, $2, $3) AS proven',
    [withdrawal.tenantId, withdrawal.assetId, withdrawal.requestedLedger],
  );
  return rows[0]!.proven;
}

export interface Attempt {
  id: string;
  withdrawalId: string;
  nonce: bigint;
  expirationLedger: number;
  func: string;
  auth: string;
  state: 'live' | 'landed' | 'dead';
  submissions: number;
  submittedAt: Date | null;
  txHash: string | null;
  outcome: string | null;
  error: string | null;
}

interface AttemptRow {
  id: string;
  withdrawal_id: string;
  nonce: string;
  expiration_ledger: string;
  func_xdr: string;
  auth_xdr: string;
  state: Attempt['state'];
  submissions: number;
  submitted_at: Date | null;
  tx_hash: string | null;
  outcome: string | null;
  error: string | null;
}

const attemptFromRow = (r: AttemptRow): Attempt => ({
  id: r.id,
  withdrawalId: r.withdrawal_id,
  nonce: BigInt(r.nonce),
  expirationLedger: Number(r.expiration_ledger),
  func: r.func_xdr,
  auth: r.auth_xdr,
  state: r.state,
  submissions: r.submissions,
  submittedAt: r.submitted_at,
  txHash: r.tx_hash,
  outcome: r.outcome,
  error: r.error,
});

/**
 * Records a signed authorization and marks the withdrawal submitted.
 *
 * Must commit before the signature is shown to anyone, including an RPC node for
 * simulation: from then on the payout can happen, whatever becomes of this process.
 * The database allows one live attempt per withdrawal, which is what rules out paying
 * twice.
 */
export async function beginAttempt(
  tx: Tx,
  params: {
    withdrawal: Withdrawal;
    nonce: bigint;
    expirationLedger: number;
    func: string;
    auth: string;
  },
): Promise<Attempt | null> {
  const { rows: current } = await tx.query<{ status: WithdrawalStatus; paused: boolean }>(
    `SELECT w.status, t.withdrawals_paused_at IS NOT NULL AS paused
       FROM withdrawals w JOIN tenants t ON t.id = w.tenant_id
      WHERE w.id = $1 FOR UPDATE OF w`,
    [params.withdrawal.id],
  );
  // The breaker may have tripped since the withdrawal was leased.
  if (current[0]?.status !== 'pending' || current[0].paused) return null;
  if (!(await isBacked(tx, params.withdrawal))) return null;

  const { rows } = await tx.query<AttemptRow>(
    `INSERT INTO withdrawal_attempts
       (id, tenant_id, withdrawal_id, nonce, expiration_ledger, func_xdr, auth_xdr, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'live') RETURNING *`,
    [
      uuid(),
      params.withdrawal.tenantId,
      params.withdrawal.id,
      params.nonce.toString(),
      params.expirationLedger,
      params.func,
      params.auth,
    ],
  );
  await tx.query(`UPDATE withdrawals SET status = 'submitted' WHERE id = $1`, [
    params.withdrawal.id,
  ]);
  return attemptFromRow(rows[0]!);
}

export async function liveAttempt(db: Queryable, withdrawalId: string): Promise<Attempt | null> {
  const { rows } = await db.query<AttemptRow>(
    `SELECT * FROM withdrawal_attempts WHERE withdrawal_id = $1 AND state = 'live'`,
    [withdrawalId],
  );
  return rows[0] ? attemptFromRow(rows[0]) : null;
}

/**
 * Attempts that had their chance. One that no submitter ever took does not count: an
 * outage of the submitter must not fail a customer's payout, only delay it. (An attempt
 * without any recorded submission counts, since its process may have died mid-way.)
 */
export async function countAttempts(db: Queryable, withdrawalId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM withdrawal_attempts
      WHERE withdrawal_id = $1 AND (handed_over OR submissions = 0)`,
    [withdrawalId],
  );
  return Number(rows[0]!.n);
}

/** Remembers the hash of a transaction about to be sent. */
export async function recordSigned(db: Queryable, attemptId: string, txHash: string) {
  await db.query('UPDATE withdrawal_attempts SET tx_hash = $2 WHERE id = $1', [attemptId, txHash]);
}

export async function recordOutcome(
  db: Queryable,
  attemptId: string,
  result: {
    outcome: string;
    error?: string | null;
    txHash?: string | null;
    reference?: string | null;
  },
): Promise<void> {
  await db.query(
    `UPDATE withdrawal_attempts SET
       submissions = submissions + 1, submitted_at = now(), outcome = $2, error = $3,
       handed_over = handed_over OR $2 <> 'unavailable',
       tx_hash = COALESCE($4, tx_hash), reference = COALESCE($5, reference)
     WHERE id = $1`,
    [
      attemptId,
      result.outcome,
      result.error?.slice(0, 500) ?? null,
      result.txHash ?? null,
      result.reference ?? null,
    ],
  );
}

/** The most recent attempt, whatever became of it. */
export async function lastAttempt(db: Queryable, withdrawalId: string): Promise<Attempt | null> {
  const { rows } = await db.query<AttemptRow>(
    `SELECT * FROM withdrawal_attempts WHERE withdrawal_id = $1
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [withdrawalId],
  );
  return rows[0] ? attemptFromRow(rows[0]) : null;
}

/** What is known about a signed attempt that has not been seen on-chain. */
export type AttemptFate =
  /** Its signature may still be valid. */
  | 'open'
  /** Its signature has expired, but nothing has confirmed yet that no event was missed. */
  | 'unproven'
  /** It did not land and never will. */
  | 'dead';

/**
 * An attempt is dead when two things are true.
 *
 * Every ledger in which its signature was valid has been ingested. Ingestion commits
 * events and progress together, so progress implies every event that the RPC served.
 *
 * And the books were found to equal the chain at or after the last of those ledgers: a
 * payout that the RPC did not tell us about would have left the pool short.
 *
 * Only then may the money be promised again, by signing another payout or by releasing
 * the hold. An RPC that drops an event must not be enough to pay twice.
 */
export async function attemptFate(
  db: Queryable,
  withdrawal: Pick<Withdrawal, 'tenantId' | 'assetId'>,
  attempt: Attempt,
): Promise<AttemptFate> {
  const { rows } = await db.query<{ ingested: boolean; proven: boolean }>(
    `SELECT c.ledger_seq >= $3 AS ingested, books_proven($1, $2, $3) AS proven
       FROM ingest_cursor c
      WHERE c.tenant_id = $1 AND c.stream = 'main'`,
    [withdrawal.tenantId, withdrawal.assetId, attempt.expirationLedger],
  );
  if (!rows[0]?.ingested) return 'open';
  return rows[0].proven ? 'dead' : 'unproven';
}

/**
 * Closes a dead attempt and re-queues its withdrawal.
 *
 * Its fate is read before the row is locked. A settlement that the progress implies was
 * committed no later than the progress, so the locked read is sure to see it.
 */
export async function closeDeadAttempt(
  tx: Tx,
  withdrawal: Withdrawal,
  attempt: Attempt,
): Promise<boolean> {
  if ((await attemptFate(tx, withdrawal, attempt)) !== 'dead') return false;
  const { rows } = await tx.query<{ status: WithdrawalStatus }>(
    'SELECT status FROM withdrawals WHERE id = $1 FOR UPDATE',
    [withdrawal.id],
  );
  if (rows[0]?.status !== 'submitted') return false;
  const { rowCount } = await tx.query(
    `UPDATE withdrawal_attempts SET state = 'dead', closed_at = now()
      WHERE id = $1 AND state = 'live'`,
    [attempt.id],
  );
  if (!rowCount) return false;
  await tx.query(`UPDATE withdrawals SET status = 'pending' WHERE id = $1`, [withdrawal.id]);
  return true;
}

/**
 * Fails a withdrawal and releases its hold. Only allowed while no signature is out:
 * releasing the hold earlier would let the customer spend money that a signed payout
 * can still move.
 */
export async function failWithdrawal(
  tx: Tx,
  id: string,
  failure: { code: string; message: string },
): Promise<boolean> {
  const { rows } = await tx.query<{ status: WithdrawalStatus; tenant_id: string }>(
    'SELECT status, tenant_id FROM withdrawals WHERE id = $1 FOR UPDATE',
    [id],
  );
  if (rows[0]?.status !== 'pending') return false;
  if (await liveAttempt(tx, id)) return false;

  await tx.query(
    `UPDATE withdrawals SET status = 'failed', error_code = $2, error = $3, lease_until = NULL
      WHERE id = $1`,
    [id, failure.code, failure.message.slice(0, 500)],
  );
  const withdrawal = await getWithdrawal(tx, rows[0].tenant_id, id);
  await enqueue(tx, withdrawal.tenantId, 'withdrawal.failed', {
    ...webhookData(withdrawal),
    error: { code: failure.code, message: failure.message.slice(0, 500) },
  });
  return true;
}

/** Books a payout that was seen on-chain: releases the hold and debits the customer. */
export async function settleWithdrawal(
  tx: Tx,
  params: { id: string; attemptId: string; txHash: string; ledgerSeq: number },
): Promise<void> {
  // Releases the hold first (trigger): the available balance must never dip below zero.
  const { rows } = await tx.query<{ tenant_id: string }>(
    `UPDATE withdrawals
        SET status = 'confirmed', tx_hash = $2, settled_ledger = $3, lease_until = NULL
      WHERE id = $1 RETURNING tenant_id`,
    [params.id, params.txHash, params.ledgerSeq],
  );
  await tx.query(
    `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2, closed_at = now() WHERE id = $1`,
    [params.attemptId, params.txHash],
  );
  const w = await getWithdrawal(tx, rows[0]!.tenant_id, params.id);
  const scope = { tenantId: w.tenantId, assetId: w.assetId };

  await post(tx, {
    tenantId: w.tenantId,
    reason: 'withdrawal',
    refType: 'withdrawal',
    refId: w.id,
    ledgerSeq: params.ledgerSeq,
    legs: [
      { account: w.accountId, amount: -w.amount },
      { account: await accountId(tx, { ...scope, kind: 'world' }), amount: w.amount },
    ],
  });
  if (w.fee > 0n) {
    await post(tx, {
      tenantId: w.tenantId,
      reason: 'fee',
      refType: 'withdrawal',
      refId: w.id,
      legs: [
        { account: w.accountId, amount: -w.fee },
        { account: await accountId(tx, { ...scope, kind: 'fees' }), amount: w.fee },
      ],
    });
  }
  await enqueue(tx, w.tenantId, 'withdrawal.confirmed', {
    ...webhookData(w),
    tx_hash: params.txHash,
    ledger: params.ledgerSeq,
  });
  await tx.query(`SELECT pg_notify('muxledger_settled', $1)`, [`${w.tenantId}/${w.assetId}`]);
}

function webhookData(w: Withdrawal): Record<string, unknown> {
  return {
    withdrawal_id: w.id,
    customer_id: w.customerId,
    external_ref: w.externalRef,
    asset: w.asset,
    asset_contract: w.token,
    amount: w.amount.toString(),
    fee: w.fee.toString(),
    destination: w.destination,
  };
}
