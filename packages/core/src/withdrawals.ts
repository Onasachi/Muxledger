import { InvalidAddressError, type ParsedAddress, parseAddress } from '@muxledger/stellar';
import { assertEnabled, resolveAsset } from './assets.js';
import { type Actor, audit } from './audit.js';
import { MAX_APART, newsOf } from './chain.js';
import { getCustomer } from './customers.js';
import type { Queryable, Tx } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { accountId, lockAvailable, post } from './ledger.js';
import { enqueue } from './outbox.js';
import { repay } from './repayments.js';
import { getTenant, pooled } from './tenants.js';
import { cut } from './text.js';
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
  /** Of every signature that is ever made for this payout. */
  nonce: bigint;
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
  nonce: string;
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
         w.settled_ledger, w.requested_ledger, w.nonce, w.error_code, w.error, w.created_at, w.updated_at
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
  nonce: BigInt(r.nonce),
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
  const tenant = pooled(await getTenant(tx, tenantId));
  // First of all, whatever else there is to say: whoever repeats a request wants to know this.
  const nonce = await freeNonce(tx, tenantId, params.idempotencyKey);
  const paid = await spentBy(tx, tenantId, nonce, { terms: params });
  if (paid) {
    // Only possible when this database has lost a payout: after a restore or a failover.
    throw new LedgerError('already_paid', 'a payout with this key has already been made', paid);
  }
  const { rowCount: known } = await tx.query(
    'SELECT 1 FROM withdrawals WHERE tenant_id = $1 AND idem_key = $2',
    [tenantId, params.idempotencyKey],
  );
  if (known) {
    throw new LedgerError('idempotency_key_reused', 'there is a payout with this key');
  }
  if (tenant.withdrawalsPausedAt) {
    throw new LedgerError('withdrawals_paused', 'withdrawals are paused', {
      reason: tenant.withdrawalsPausedReason,
    });
  }
  const asset = await resolveAsset(tx, tenantId, params.asset);
  assertEnabled(asset);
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
    // The triggers on this table place the hold, and give it its nonce.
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

/**
 * The nonce that a payout will have. It depends on the account and the idempotency key only, so
 * that a payout which is requested again after a database lost it gets the one it had. (Two keys
 * of one tenant share their first choice about once in the lifetime of the universe.)
 */
async function freeNonce(tx: Tx, tenantId: string, idempotencyKey: string): Promise<bigint> {
  const { rows } = await tx.query<{ nonce: string }>('SELECT free_nonce($1, $2) AS nonce', [
    tenantId,
    idempotencyKey,
  ]);
  return BigInt(rows[0]!.nonce);
}

/**
 * The outflow that spent a nonce without being booked as the payout it belongs to. Either
 * this database does not know that payout (any more), or knows it under other terms.
 *
 * @param options.despite event IDs that a human has looked into
 * @param options.terms which of them it is, if a transaction has made several payouts
 */
export async function spentBy(
  db: Queryable,
  tenantId: string,
  nonce: bigint,
  options: {
    despite?: string[];
    terms?: { asset: string; amount: bigint; destination: string };
  } = {},
): Promise<{ tx_hash: string; ledger: number; event_id: string } | null> {
  const { despite = [], terms } = options;
  const pays = terms ? addressOf(terms.destination) : null;
  const { rows } = await db.query<{ tx_hash: string; ledger_seq: string; event_id: string }>(
    `SELECT e.tx_hash, e.ledger_seq, e.event_id
       FROM chain_events e JOIN assets a ON a.id = e.asset_id
      WHERE e.tenant_id = $1 AND e.status = 'unexpected' AND e.spent_nonces @> ARRAY[$2::bigint]
        AND e.event_id <> ALL($3)
      ORDER BY (SELECT count(*) FROM unnest(ARRAY[
                  e.amount = $4::numeric, e.to_addr = $5, e.to_muxed_id = $6::numeric,
                  $7 IN (a.code, a.contract_c, a.id::text, a.code || ':' || a.issuer)]) AS fits
                 WHERE fits) DESC, e.id
      LIMIT 1`,
    [
      tenantId,
      nonce.toString(),
      despite,
      terms?.amount.toString() ?? null,
      pays?.base ?? null,
      pays?.muxedId?.toString() ?? null,
      terms?.asset ?? null,
    ],
  );
  const r = rows[0];
  return r ? { tx_hash: r.tx_hash, ledger: Number(r.ledger_seq), event_id: r.event_id } : null;
}

export type Elsewhere =
  | 'no'
  /** So somebody says. Nobody else has been asked. */
  | 'unproven'
  /** This event is the payout, as far as anybody can see. It was booked as something else. */
  | { fits: string }
  /** In this transaction, on something else. */
  | { tx_hash: string };

/**
 * Whether the nonce of a payout was spent on something else. Then it cannot be made any more.
 *
 * @param despite event IDs that a human has looked into
 */
export async function spentElsewhere(
  db: Queryable,
  withdrawal: Pick<
    Withdrawal,
    'tenantId' | 'assetId' | 'nonce' | 'amount' | 'destination' | 'destinationBase'
  >,
  despite: string[] = [],
): Promise<Elsewhere> {
  const pays = addressOf(withdrawal.destination);
  const { rows } = await db.query<{
    event_id: string;
    tx_hash: string;
    fits: boolean;
    compared: boolean;
  }>(
    `SELECT e.event_id, e.tx_hash,
            -- As in matchWithdrawal().
            e.asset_id = $3 AND e.amount = $4 AND CASE e.event_type
              WHEN 'clawback' THEN false
              WHEN 'burn' THEN s.issuer IS NOT DISTINCT FROM $5
              ELSE e.to_addr = $5 AND e.to_muxed_id IS NOT DISTINCT FROM $6 END AS fits,
            -- This one, and those of the asset that the payout is of: it may be among them.
            e.ledger_seq <= LEAST(a.ledger_seq, own.ledger_seq) AS compared
       FROM (SELECT * FROM chain_events
              WHERE tenant_id = $1 AND status = 'unexpected' AND spent_nonces @> ARRAY[$2::bigint]
                AND event_id <> ALL($7)
             -- Found by that, however many there are of an asset.
             OFFSET 0) e
       JOIN assets s ON s.id = e.asset_id
       JOIN event_audits a ON a.tenant_id = e.tenant_id AND a.asset_id = e.asset_id
       JOIN event_audits own ON own.tenant_id = e.tenant_id AND own.asset_id = $3
      ORDER BY e.id`,
    [
      withdrawal.tenantId,
      withdrawal.nonce.toString(),
      withdrawal.assetId,
      withdrawal.amount.toString(),
      withdrawal.destinationBase,
      pays?.muxedId?.toString() ?? null,
      despite,
    ],
  );
  if (!rows[0]) return 'no';
  // (What has no destination pays nobody.)
  const payout = pays && rows.find((r) => r.fits);
  if (payout) return { fits: payout.event_id };
  return rows.every((r) => r.compared) ? { tx_hash: rows[0].tx_hash } : 'unproven';
}

/** Null for what is none: whoever wrote that did not ask the API, and nothing is signed for it. */
export function addressOf(destination: string): ParsedAddress | null {
  try {
    return parseAddress(destination);
  } catch (error) {
    if (!(error instanceof InvalidAddressError)) throw error;
    return null;
  }
}

/** What spent the nonce of a payout, if that was the payout and is booked as something else. */
export async function bookedElsewhere(db: Queryable, withdrawal: Withdrawal) {
  const elsewhere = await spentElsewhere(db, withdrawal);
  return typeof elsewhere === 'object' && 'fits' in elsewhere ? elsewhere.fits : null;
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
 * It holds something that turned out never to have arrived, and that they have not paid back since.
 * (That somebody else has borne it is no reason to pay it out.)
 */
const HELD_BACK = (w: string) =>
  `CASE WHEN ${w}.unfunded > 0 THEN held_back(${w}.id) > 0 ELSE false END`;

/** Why a payout is not made that holds something that never arrived. */
export const NEVER_ARRIVED = 'its money never arrived';

/**
 * Why nothing may be sent for a withdrawal at the moment, not even again: payouts are
 * paused, or its asset or customer was disabled after it was requested.
 */
export async function sendingStopped(db: Queryable, withdrawalId: string): Promise<string | null> {
  const { rows } = await db.query<{ reason: string | null }>(
    `SELECT CASE WHEN t.withdrawals_paused_at IS NOT NULL THEN 'payouts are paused'
                 WHEN NOT a.enabled THEN 'the asset is disabled'
                 WHEN c.status <> 'active' THEN 'the customer is disabled'
                 WHEN ${HELD_BACK('w')} THEN '${NEVER_ARRIVED}' END AS reason
       FROM withdrawals w
       JOIN tenants t ON t.id = w.tenant_id
       JOIN assets a ON a.id = w.asset_id
       JOIN customers c ON c.id = w.customer_id
      WHERE w.id = $1`,
    [withdrawalId],
  );
  return rows[0]?.reason ?? null;
}

/**
 * Leases open withdrawals that are due, tenants in turns. Those that may not be signed are
 * skipped, as far as that is known without looking at each of them, but withdrawals that already
 * have a signature out must be followed to their end.
 */
export async function leaseWithdrawals(
  db: Queryable,
  params: { limit: number; leaseSeconds: number },
): Promise<Withdrawal[]> {
  const { rows } = await db.query<{ id: string; tenant_id: string }>(
    `UPDATE withdrawals w
        SET lease_until = now() + make_interval(secs => $2)
       FROM (
         SELECT id FROM (
           SELECT mine.id, mine.next_attempt_at,
                  row_number() OVER (PARTITION BY t.id
                                     ORDER BY mine.next_attempt_at, mine.id) AS turn
             FROM tenants t
            CROSS JOIN LATERAL (
              SELECT x.id, x.next_attempt_at FROM withdrawals x
                JOIN assets a ON a.id = x.asset_id
                JOIN customers c ON c.id = x.customer_id
               WHERE x.tenant_id = t.id AND x.status IN ('pending','submitted')
                 AND x.next_attempt_at <= now()
                 AND (x.lease_until IS NULL OR x.lease_until < now())
                 AND (x.status = 'submitted'
                      OR (t.withdrawals_paused_at IS NULL AND a.enabled
                          AND c.status = 'active'))
               ORDER BY x.next_attempt_at, x.id
               LIMIT $1
                 FOR UPDATE OF x SKIP LOCKED
            ) mine
         ) q
          ORDER BY turn, next_attempt_at, id
          LIMIT $1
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
 * How old a proof may be, in ledgers, before something is done that cannot be undone. Less
 * than what the chain remembers: what was paid by a database that has forgotten it is either
 * in the events that were compared, or the chain says that its nonce was spent.
 *
 * (More than `MAX_APART`, or nothing would ever be proven. The chain remembers for a day, and
 * a local network for some minutes.)
 */
export const PROVEN_WITHIN = 100;

/**
 * Whether the money for a payout has been shown to exist: the books equalled the chain at
 * or after the ledger that ingestion had reached when the payout was requested, and lately.
 *
 * @param tip where the chain is
 */
export async function isBacked(
  db: Queryable,
  withdrawal: Pick<Withdrawal, 'tenantId' | 'assetId' | 'requestedLedger'>,
  tip: number,
): Promise<boolean> {
  return booksProven(db, withdrawal, Math.max(withdrawal.requestedLedger, tip - PROVEN_WITHIN));
}

async function booksProven(
  db: Queryable,
  { tenantId, assetId }: Pick<Withdrawal, 'tenantId' | 'assetId'>,
  since: number,
): Promise<boolean> {
  const { rows } = await db.query<{ proven: boolean }>(
    'SELECT books_proven($1, $2, $3) AS proven',
    [tenantId, assetId, since],
  );
  return rows[0]!.proven;
}

export interface Attempt {
  id: string;
  withdrawalId: string;
  nonce: bigint;
  /** It cannot have landed before. */
  signedLedger: number;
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
  signed_ledger: string;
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
  signedLedger: Number(r.signed_ledger),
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
    /** Where the chain is, according to whoever says that it is furthest. */
    tip: number;
    signedLedger: number;
    expirationLedger: number;
    func: string;
    auth: string;
  },
): Promise<Attempt | null> {
  // A server that is set to lose its last moments must not lose this one.
  await tx.query(
    `SELECT set_config('synchronous_commit', 'on', true)
      WHERE current_setting('synchronous_commit') = 'off'`,
  );
  const { rows: current } = await tx.query<{ status: WithdrawalStatus; stopped: boolean }>(
    // The shared locks make whoever pauses or disables wait for signatures under way, so
    // that afterwards there are none.
    `SELECT w.status, t.withdrawals_paused_at IS NOT NULL
              OR NOT a.enabled OR c.status <> 'active' OR ${HELD_BACK('w')} AS stopped
       FROM withdrawals w
       JOIN tenants t ON t.id = w.tenant_id
       JOIN assets a ON a.id = w.asset_id
       JOIN customers c ON c.id = w.customer_id
      WHERE w.id = $1 FOR UPDATE OF w FOR SHARE OF t, a, c`,
    [params.withdrawal.id],
  );
  // The breaker may have tripped since the withdrawal was leased.
  if (current[0]?.status !== 'pending' || current[0].stopped) return null;
  if (!(await isBacked(tx, params.withdrawal, params.tip))) return null;
  if (await spentBy(tx, params.withdrawal.tenantId, params.withdrawal.nonce)) return null;

  const { rows } = await tx.query<AttemptRow>(
    `INSERT INTO withdrawal_attempts
       (id, tenant_id, withdrawal_id, nonce, signed_ledger, expiration_ledger, func_xdr, auth_xdr,
        state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'live') RETURNING *`,
    [
      uuid(),
      params.withdrawal.tenantId,
      params.withdrawal.id,
      params.withdrawal.nonce.toString(),
      params.signedLedger,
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
      WHERE withdrawal_id = $1 AND (handed_over OR submissions = 0) AND func_xdr <> ''`,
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
       submissions = LEAST(submissions, 1000000) + 1, submitted_at = now(), outcome = $2, error = $3,
       handed_over = handed_over OR $2 <> 'unavailable',
       tx_hash = COALESCE($4, tx_hash), reference = COALESCE($5, reference)
     WHERE id = $1`,
    [
      attemptId,
      result.outcome,
      result.error == null ? null : cut(result.error),
      result.txHash ?? null,
      result.reference ?? null,
    ],
  );
}

/** The most recent attempt, whatever became of it. */
export async function lastAttempt(db: Queryable, withdrawalId: string): Promise<Attempt | null> {
  const { rows } = await db.query<AttemptRow>(
    `SELECT * FROM withdrawal_attempts WHERE withdrawal_id = $1 AND func_xdr <> ''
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

/** How it is known that the nonce of an expired signature was not spent. */
export type Unspent =
  /** The chain was asked, at a ledger at which it would still have known. */
  | { ledger: number }
  /** A human says so, having looked into the events that might be the payout. */
  | { declaredBy: Actor; despite: string[] };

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
  unspent: Unspent,
): Promise<boolean> {
  if ((await attemptFate(tx, withdrawal, attempt)) !== 'dead') return false;
  const human = 'declaredBy' in unspent ? unspent : null;
  if (await fittingOutflow(tx, withdrawal, attempt, human?.despite)) return false;
  const { rows } = await tx.query<{ status: WithdrawalStatus }>(
    'SELECT status FROM withdrawals WHERE id = $1 FOR UPDATE',
    [withdrawal.id],
  );
  if (rows[0]?.status !== 'submitted') return false;
  const { rowCount } = human
    ? await tx.query(
        `UPDATE withdrawal_attempts SET state = 'dead', closed_at = now(), declared_by = $2
          WHERE id = $1 AND state = 'live'`,
        [attempt.id, human.declaredBy],
      )
    : await tx.query(
        `UPDATE withdrawal_attempts SET state = 'dead', closed_at = now(), unspent_ledger = $2
          WHERE id = $1 AND state = 'live'`,
        [attempt.id, 'ledger' in unspent ? unspent.ledger : null],
      );
  if (!rowCount) return false;
  await tx.query(`UPDATE withdrawals SET status = 'pending' WHERE id = $1`, [withdrawal.id]);
  return true;
}

/** How it is known that a payout which is not signed was not made, and will not be. */
export type Unmade =
  /**
   * The chain was asked at this ledger, and had not seen its nonce. (A human has looked into these
   * events, which are said to have spent it.)
   */
  | { unspentAt: number; signatureLedgers: number; despite?: string[] }
  /** Its nonce was spent on something else. */
  | 'spent_elsewhere';

export type Failing =
  | 'failed'
  /** It is signed, or over. */
  | 'not_pending'
  /** The books have not been found to match the chain lately. */
  | 'unproven'
  /** This database may have forgotten something: see `noticeGap`. */
  | 'replaced'
  /** Nobody is reading the chain. */
  | 'not_reading'
  /** A signature that it has forgotten can be valid until this ledger. */
  | { until: number };

/**
 * Fails a withdrawal and releases its hold. Only allowed while no signature is out, not even
 * one that this database does not know of (any more): releasing the hold earlier would let the
 * customer spend money that a signed payout can still move.
 */
export async function failWithdrawal(
  tx: Tx,
  id: string,
  failure: { code: string; message: string },
  unmade: Unmade,
): Promise<Failing> {
  // Proofs are read before the row is locked, so that what they imply is seen below.
  const { rows: before } = await tx.query<WithdrawalRow>(`${SELECT} WHERE w.id = $1`, [id]);
  if (!before[0]) return 'not_pending';
  const refusal = await mayHaveBeenMade(tx, fromRow(before[0]), unmade);
  const { rows } = await tx.query<{ status: WithdrawalStatus; tenant_id: string }>(
    'SELECT status, tenant_id FROM withdrawals WHERE id = $1 FOR UPDATE',
    [id],
  );
  if (rows[0]?.status !== 'pending') return 'not_pending';
  if (await liveAttempt(tx, id)) return 'not_pending';
  if (refusal) return refusal;

  const { rows: held } = await tx.query<{ amount: string }>('SELECT held_back($1) AS amount', [id]);
  const message = cut(failure.message);
  await tx.query(
    `UPDATE withdrawals SET status = 'failed', error_code = $2, error = $3, lease_until = NULL
      WHERE id = $1`,
    [id, failure.code, message],
  );
  const withdrawal = await getWithdrawal(tx, rows[0].tenant_id, id);
  await takeBack(tx, withdrawal, BigInt(held[0]!.amount));
  await enqueue(
    tx,
    withdrawal.tenantId,
    'withdrawal.failed',
    { ...webhookData(withdrawal), error: { code: failure.code, message } },
    withdrawal.id,
  );
  return 'failed';
}

/** Of a hold that was released, what had never arrived goes to where its loss was booked. */
async function takeBack(tx: Tx, withdrawal: Withdrawal, held: bigint): Promise<void> {
  const { tenantId, assetId, customerId, accountId: account } = withdrawal;
  if (held === 0n) return;
  const available = await lockAvailable(tx, account);
  await repay(tx, {
    tenantId,
    assetId,
    customerId,
    account,
    suspense: await accountId(tx, { tenantId, assetId, kind: 'suspense' }),
    most: available < held ? available : held,
  });
}

/**
 * Why a payout may have been made after all, if it may, although this database does not know
 * that it was signed.
 *
 * It was not made: what was paid long ago is among the events, which were compared with the
 * chain lately, and of what was paid since then the chain would say that its nonce is spent.
 * And it will not be made: if this database has forgotten something, whatever was signed
 * before that has expired.
 */
async function mayHaveBeenMade(
  tx: Tx,
  withdrawal: Withdrawal,
  unmade: Unmade,
): Promise<Failing | null> {
  if (unmade === 'spent_elsewhere') {
    const elsewhere = await spentElsewhere(tx, withdrawal);
    return typeof elsewhere === 'object' && 'tx_hash' in elsewhere ? null : 'unproven';
  }
  const { rows } = await tx.query<{
    behind_ledger: string | null;
    known: boolean;
    reading: boolean;
    longest: string;
  }>(
    `SELECT c.behind_ledger, lineage_is_known() AND reading_is_known($1) AS known,
            COALESCE(c.polled_at > now() - interval '2 minutes', false) AS reading,
            -- Of the latest, so that it does not become slower with time.
            (SELECT COALESCE(max(a.expiration_ledger - a.signed_ledger), 0)
               FROM (SELECT id FROM withdrawals WHERE tenant_id = $1
                      ORDER BY created_at DESC LIMIT 500) w
               JOIN withdrawal_attempts a ON a.withdrawal_id = w.id AND a.func_xdr <> ''
                                         AND a.signed_ledger > 0
            ) AS longest
       FROM ingest_cursor c WHERE c.tenant_id = $1 AND c.stream = 'main'`,
    [withdrawal.tenantId],
  );
  const { behind_ledger: behind, known, reading, longest } = rows[0]!;
  if (!known) return reading ? 'replaced' : 'not_reading';
  if (!Number.isSafeInteger(unmade.signatureLedgers) || unmade.signatureLedgers < 0) {
    throw new Error(`signatures cannot be valid for ${unmade.signatureLedgers} ledgers`);
  }
  if ((await spentElsewhere(tx, withdrawal, unmade.despite)) !== 'no') return 'unproven';
  const valid = Math.max(Number(longest), unmade.signatureLedgers);
  const until = behind === null ? 0 : Number(behind) + valid + MAX_APART;
  if (unmade.unspentAt < until) return { until };
  const proven = await booksProven(tx, withdrawal, unmade.unspentAt - PROVEN_WITHIN);
  return proven ? null : 'unproven';
}

/**
 * Notices that this database may have forgotten something, when the chain was at a ledger: it was
 * restored, it took over, or nobody has read the chain for a while, in which a disk may have been
 * put back. Both whoever compares and whoever signs have to, before a payout is given up on, and
 * the later one counts: nobody's word is enough for when that was.
 */
export async function noticeGap(
  db: Queryable,
  ledger: number,
): Promise<{ replaced: boolean; interrupted: boolean }> {
  const { rows } = await db.query<{ replaced: boolean; interrupted: boolean }>(
    `SELECT notice_lineage($1) AS replaced, notice_reading($1) AS interrupted
      WHERE NOT nothing_to_notice()`,
    [ledger],
  );
  return rows[0] ?? { replaced: false, interrupted: false };
}

/** Whether there is nothing that whoever asks has to notice. */
export async function nothingToNotice(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ nothing: boolean }>('SELECT nothing_to_notice() AS nothing');
  return rows[0]!.nothing;
}

/**
 * A human's word that an expired signature was never used, for when the chain cannot be
 * asked any more. Everything that can still be checked is.
 */
export async function declareUnpaid(
  tx: Tx,
  withdrawal: Withdrawal,
  params: { actor: Actor; reason: string; despite?: string[] },
): Promise<
  | 'done'
  | 'no_attempt'
  | 'open'
  | 'unproven'
  | { madeIn: string }
  | { spentIn: string }
  | { fits: string }
> {
  const { actor, reason, despite = [] } = params;
  const attempt = await liveAttempt(tx, withdrawal.id);
  if (!attempt) return 'no_attempt';
  // Whatever that was: its signature was used in there. If it was this payout, that is not up
  // to anybody.
  const booked = await bookedElsewhere(tx, withdrawal);
  if (booked) return { madeIn: booked };
  const used = await spentBy(tx, withdrawal.tenantId, attempt.nonce, { despite });
  if (used) return { spentIn: used.event_id };
  const fate = await attemptFate(tx, withdrawal, attempt);
  if (fate !== 'dead') return fate;
  const fits = await fittingOutflow(tx, withdrawal, attempt, despite);
  if (fits) return { fits };
  const closed = await closeDeadAttempt(tx, withdrawal, attempt, { declaredBy: actor, despite });
  if (!closed) return 'no_attempt';
  await audit(tx, withdrawal.tenantId, {
    actor,
    action: 'withdrawal.declared_unpaid',
    target: withdrawal.id,
    detail: { attempt: attempt.id, nonce: attempt.nonce.toString(), reason, despite },
  });
  return 'done';
}

/**
 * An unexplained outflow on the terms of a payout whose signature was out: for all that is
 * known, it was the payout. The money is not promised again before a human has looked.
 *
 * @param despite event IDs that a human has looked into
 * @returns its event ID
 */
export async function fittingOutflow(
  db: Queryable,
  withdrawal: Withdrawal,
  attempt: Attempt,
  despite: string[] = [],
): Promise<string | null> {
  const { rows } = await db.query<{ event_id: string }>(
    `SELECT event_id FROM chain_events
      WHERE tenant_id = $1 AND asset_id = $2 AND direction = 'out' AND status = 'unexpected'
        AND amount = $3 AND ledger_seq >= $4 AND event_type <> 'clawback'
        AND (to_addr = $5 OR event_type = 'burn') AND event_id <> ALL($6)
      ORDER BY id LIMIT 1`,
    [
      withdrawal.tenantId,
      withdrawal.assetId,
      withdrawal.amount.toString(),
      attempt.signedLedger,
      withdrawal.destinationBase,
      despite,
    ],
  );
  return rows[0]?.event_id ?? null;
}

/**
 * Books a payout that was seen on-chain: releases the hold and debits the customer.
 *
 * Usually one of its attempts is live. After a restore there may be none: the nonce says
 * that this payout was made, whatever this database remembers.
 */
export async function settleWithdrawal(
  tx: Tx,
  params: { id: string; txHash: string; ledgerSeq: number },
): Promise<void> {
  // Releases the hold first (trigger): the available balance must never dip below zero.
  const { rows } = await tx.query<{ tenant_id: string }>(
    `UPDATE withdrawals
        SET status = 'confirmed', tx_hash = $2, settled_ledger = $3, lease_until = NULL
      WHERE id = $1 RETURNING tenant_id`,
    [params.id, params.txHash, params.ledgerSeq],
  );
  const w = await getWithdrawal(tx, rows[0]!.tenant_id, params.id);
  const { rowCount: signedHere } = await tx.query(
    `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2, closed_at = now()
      WHERE withdrawal_id = $1 AND state = 'live'`,
    [w.id, params.txHash],
  );
  if (!signedHere) {
    await tx.query(
      `INSERT INTO withdrawal_attempts
         (id, tenant_id, withdrawal_id, nonce, signed_ledger, expiration_ledger, func_xdr,
          auth_xdr, state, outcome, tx_hash, closed_at)
       VALUES ($1, $2, $3, $4, $5, $5, '', '', 'landed', 'found', $6, now())`,
      [uuid(), w.tenantId, w.id, w.nonce.toString(), params.ledgerSeq, params.txHash],
    );
  }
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
  const { rows: undone } = await tx.query<{ times: number }>('SELECT times_undone($1) AS times', [
    w.id,
  ]);
  await enqueue(
    tx,
    w.tenantId,
    'withdrawal.confirmed',
    { ...webhookData(w), tx_hash: params.txHash, ledger: params.ledgerSeq },
    newsOf(w.id, undone[0]!.times),
  );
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
