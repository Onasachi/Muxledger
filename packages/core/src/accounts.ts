import { createHash, randomBytes } from 'node:crypto';
import { numberedAddress, parseAddress } from '@muxledger/stellar';
import { type Asset, resolveAsset } from './assets.js';
import type { SecretBox } from './crypto.js';
import { nextMuxedId } from './customers.js';
import { type Database, pgCode, type Queryable, type Tx, UNIQUE_VIOLATION } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid } from './ids.js';
import { enqueue } from './outbox.js';

/**
 * Accounts that customers hold themselves.
 *
 * A business asks for a customer's account and gets a link to the signing page, where the customer
 * makes it: with a passkey (a smart account that only their passkeys control) or with their own
 * wallet. A business asks for payments in the same way, and the customer approves each one there.
 * A customer with a passkey account can also give a business an allowance: a rule on their own
 * account with which a key of the business's moves up to a limit, to one address, until the
 * customer ends it. The API asks; the signing service sees through what the customer did. Neither
 * moves anything without the customer.
 */

export type CustomerAccountKind = 'passkey' | 'wallet';

export interface CustomerAccount {
  id: string;
  tenantId: string;
  /** The business's own ID of its customer. */
  externalRef: string;
  /** How the customer controls it; null until they made it on the signing page. */
  kind: CustomerAccountKind | null;
  /** `C...` for a passkey account, the wallet's own `G...` otherwise. */
  address: string | null;
  /** Its number at the business: the customer's number, as pooled customers have one. */
  muxedId: bigint;
  /**
   * The address that the customer is given to be paid at: their account's, with their number.
   * `W...` for a passkey account, `M...` for a wallet's. What is paid there arrives in their own
   * account, and its deposit says the number. Null until they made the account.
   */
  depositAddress: string | null;
  setUpAt: Date | null;
  createdAt: Date;
}

export type SigningRequestKind =
  | 'set_up'
  | 'payment'
  | 'add_device'
  | 'allowance'
  | 'end_allowance';
export type SigningRequestStatus =
  | 'waiting'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'declined'
  | 'cancelled'
  | 'expired';

/** Something that a business asked a customer to do on the signing page. */
export interface SigningRequest {
  id: string;
  tenantId: string;
  accountId: string;
  /** The business's own ID of the customer whose account it is. */
  accountRef: string;
  kind: SigningRequestKind;
  /** One that still waits past its time has expired, whether or not that was written down. */
  status: SigningRequestStatus;
  /** Of a payment, and of an allowance (`amount` is then the most of one transfer). */
  asset: Pick<Asset, 'id' | 'code' | 'issuer' | 'contract' | 'decimals'> | null;
  amount: bigint | null;
  destination: string | null;
  /** Of an allowance: the most in any `periodSeconds`, the business's key, and its end if any. */
  perPeriod: bigint | null;
  periodSeconds: number | null;
  spender: string | null;
  validUntil: Date | null;
  /** The rule on the network: of an allowance once confirmed; of an end, the one it removes. */
  ruleId: number | null;
  /** Of an end: the allowance that it ends. */
  allowanceId: string | null;
  returnUrl: string | null;
  passkeyId: string | null;
  txHash: string | null;
  error: string | null;
  /** What the customer pays back of the network fee, in stroops of XLM; null when they pay none. */
  networkFee: bigint | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface Passkey {
  id: string;
  credentialId: Buffer;
  /** P-256, uncompressed. */
  publicKey: Buffer;
  /** As the account knows it. */
  keyData: Buffer;
  /** Since when it signs for the account; null if it never did. */
  signerSince: Date | null;
  createdAt: Date;
}

/** A request as the signing service sees it, with what it needs to see it through. */
export interface OpenSigningRequest extends SigningRequest {
  businessName: string;
  account: CustomerAccount;
  passkeys: Passkey[];
  /** What the customer's passkey or wallet signs, while it is being prepared and after. */
  challenge: Buffer | null;
  /** The authorization entry, as XDR: unsigned while it waits, signed once it was submitted. */
  entry: string | null;
  expirationLedger: number | null;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long the link of a request works, in seconds: unless asked otherwise, and at most. */
export const REQUEST_LIFETIME: Record<SigningRequestKind, { usual: number; most: number }> = {
  set_up: { usual: 7 * DAY, most: 30 * DAY },
  payment: { usual: HOUR, most: 7 * DAY },
  add_device: { usual: DAY, most: 7 * DAY },
  allowance: { usual: DAY, most: 7 * DAY },
  end_allowance: { usual: DAY, most: 7 * DAY },
};
/** An allowance's period, in seconds, as the payout policy takes it; and how far off its end may be. */
const PERIOD = { least: HOUR, most: 365 * DAY };
const ALLOWANCE_ENDS_WITHIN = 10 * 365 * DAY;
/** A backup device that the signing page asks for, right after the account was made. */
const DEVICE_AFTER_SET_UP = HOUR;

// ---------------------------------------------------------------- accounts

interface AccountRow {
  id: string;
  tenant_id: string;
  external_ref: string;
  kind: CustomerAccountKind | null;
  address: string | null;
  muxed_id: string;
  set_up_at: Date | null;
  created_at: Date;
}

const ACCOUNT = 'id, tenant_id, external_ref, kind, address, muxed_id, set_up_at, created_at';

const account = (r: AccountRow): CustomerAccount => ({
  id: r.id,
  tenantId: r.tenant_id,
  externalRef: r.external_ref,
  kind: r.kind,
  address: r.address,
  muxedId: BigInt(r.muxed_id),
  depositAddress: r.address === null ? null : numberedAddress(r.address, BigInt(r.muxed_id)),
  setUpAt: r.set_up_at,
  createdAt: r.created_at,
});

/** Makes the record of a customer's account, for them to set up. One per customer. */
export async function createCustomerAccount(
  tx: Queryable,
  tenantId: string,
  externalRef: string,
): Promise<CustomerAccount> {
  if (externalRef.length < 1 || externalRef.length > 255 || externalRef.trim() === '') {
    throw new LedgerError('invalid_request', 'external_ref must be 1 to 255 characters');
  }
  // Their number, as a pooled customer would have one: their address to be paid at has it.
  const muxedId = await nextMuxedId(tx, tenantId);
  const { rows } = await tx.query<AccountRow>(
    `INSERT INTO customer_accounts (tenant_id, external_ref, muxed_id) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, external_ref) DO NOTHING RETURNING ${ACCOUNT}`,
    [tenantId, externalRef, muxedId.toString()],
  );
  if (rows[0]) return account(rows[0]);
  const existing = await findCustomerAccount(tx, tenantId, { externalRef });
  throw new LedgerError('account_exists', 'this customer has an account already', {
    account_id: existing?.id,
  });
}

export async function findCustomerAccount(
  db: Queryable,
  tenantId: string,
  by: { id?: string; externalRef?: string; address?: string },
): Promise<CustomerAccount | null> {
  if (by.id !== undefined && !isUuid(by.id)) return null;
  const { rows } = await db.query<AccountRow>(
    `SELECT ${ACCOUNT} FROM customer_accounts
      WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2)
        AND ($3::text IS NULL OR external_ref = $3) AND ($4::text IS NULL OR address = $4)
      LIMIT 2`,
    [tenantId, by.id ?? null, by.externalRef ?? null, by.address ?? null],
  );
  return rows.length === 1 ? account(rows[0]!) : null;
}

export async function getCustomerAccount(
  db: Queryable,
  tenantId: string,
  id: string,
): Promise<CustomerAccount> {
  const found = await findCustomerAccount(db, tenantId, { id });
  if (!found) throw new LedgerError('account_not_found', 'no such account');
  return found;
}

/** Newest first. */
export async function listCustomerAccounts(
  db: Queryable,
  tenantId: string,
  params: {
    limit: number;
    before?: string;
    externalRef?: string;
    kind?: CustomerAccountKind | 'none';
  },
): Promise<CustomerAccount[]> {
  const { rows } = await db.query<AccountRow>(
    `SELECT ${ACCOUNT} FROM customer_accounts a
      WHERE a.tenant_id = $1
        AND ($2::uuid IS NULL OR (a.created_at, a.id) < (SELECT b.created_at, b.id
                                                          FROM customer_accounts b
                                                         WHERE b.tenant_id = $1 AND b.id = $2))
        AND ($3::text IS NULL OR a.external_ref = $3)
        AND ($4::text IS NULL OR a.kind = $4 OR ($4 = 'none' AND a.kind IS NULL))
      ORDER BY a.created_at DESC, a.id DESC LIMIT $5`,
    [
      tenantId,
      params.before && isUuid(params.before) ? params.before : null,
      params.externalRef ?? null,
      params.kind ?? null,
      params.limit,
    ],
  );
  return rows.map(account);
}

// ---------------------------------------------------------------- requests: asking

interface RequestRow {
  id: string;
  tenant_id: string;
  customer_account_id: string;
  account_ref: string;
  kind: SigningRequestKind;
  status: SigningRequestStatus;
  asset_id: string | null;
  asset_code: string | null;
  asset_issuer: string | null;
  asset_contract: string | null;
  asset_decimals: number | null;
  amount: string | null;
  destination: string | null;
  return_url: string | null;
  passkey_id: string | null;
  tx_hash: string | null;
  error: string | null;
  network_fee: string | null;
  per_period: string | null;
  period_seconds: number | null;
  spender: string | null;
  valid_until: Date | null;
  rule_id: number | null;
  allowance_id: string | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

const REQUEST = `r.id, r.tenant_id, r.customer_account_id, ca.external_ref AS account_ref, r.kind,
  CASE WHEN r.status = 'waiting' AND r.expires_at <= now() THEN 'expired' ELSE r.status END
    AS status,
  r.asset_id, s.code AS asset_code, s.issuer AS asset_issuer, s.contract_c AS asset_contract,
  s.decimals AS asset_decimals, r.amount::text AS amount, r.destination, r.return_url,
  r.passkey_id, r.tx_hash, r.error, r.network_fee::text AS network_fee,
  r.per_period::text AS per_period, r.period_seconds, r.spender, r.valid_until, r.rule_id,
  r.allowance_id, r.expires_at, r.created_at, r.updated_at`;
const FROM_REQUESTS = `signing_requests r
  JOIN customer_accounts ca ON ca.tenant_id = r.tenant_id AND ca.id = r.customer_account_id
  LEFT JOIN assets s ON s.tenant_id = r.tenant_id AND s.id = r.asset_id`;

const request = (r: RequestRow): SigningRequest => ({
  id: r.id,
  tenantId: r.tenant_id,
  accountId: r.customer_account_id,
  accountRef: r.account_ref,
  kind: r.kind,
  status: r.status,
  asset:
    r.asset_id === null
      ? null
      : {
          id: r.asset_id,
          code: r.asset_code!,
          issuer: r.asset_issuer,
          contract: r.asset_contract!,
          decimals: r.asset_decimals!,
        },
  amount: r.amount === null ? null : BigInt(r.amount),
  destination: r.destination,
  returnUrl: r.return_url,
  passkeyId: r.passkey_id,
  txHash: r.tx_hash,
  error: r.error,
  networkFee: r.network_fee === null ? null : BigInt(r.network_fee),
  perPeriod: r.per_period === null ? null : BigInt(r.per_period),
  periodSeconds: r.period_seconds,
  spender: r.spender,
  validUntil: r.valid_until,
  ruleId: r.rule_id,
  allowanceId: r.allowance_id,
  expiresAt: r.expires_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** The secret in the link of a request is never kept, only this. */
export function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** 32 random bytes, as base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface AskOptions {
  /** Where the customer goes back to, in the business's app. */
  returnUrl?: string | null;
  /** How long the link works, in seconds. */
  expiresIn?: number;
}

/** A request and the secret of its link, which is shown this once. */
export interface Asked {
  request: SigningRequest;
  token: string;
}

/** Asks the customer to make their account. */
export async function askToSetUp(
  tx: Tx,
  tenantId: string,
  accountId: string,
  options: AskOptions = {},
): Promise<Asked> {
  const found = await getCustomerAccount(tx, tenantId, accountId);
  if (found.kind !== null) {
    throw new LedgerError('already_set_up', 'the customer made this account already');
  }
  return insertRequest(tx, tenantId, found.id, 'set_up', options);
}

/** Asks the customer to approve a payment out of their account. */
export async function askForPayment(
  tx: Tx,
  tenantId: string,
  accountId: string,
  params: AskOptions & { asset: string; amount: bigint; destination: string },
): Promise<Asked> {
  const found = await getCustomerAccount(tx, tenantId, accountId);
  if (found.address === null) {
    throw new LedgerError('not_set_up', 'the customer has not made this account yet');
  }
  if (params.amount <= 0n || params.amount >= 2n ** 127n) {
    throw new LedgerError('invalid_amount', 'amount must be positive');
  }
  const asset = await resolveAsset(tx, tenantId, params.asset);
  checkDestination(params.destination, found, asset);
  return insertRequest(tx, tenantId, found.id, 'payment', params, {
    assetId: asset.id,
    amount: params.amount,
    destination: params.destination,
  });
}

/** Asks the customer to add a backup device to their passkey account. */
export async function askForDevice(
  tx: Tx,
  tenantId: string,
  accountId: string,
  options: AskOptions = {},
): Promise<Asked> {
  const found = await getCustomerAccount(tx, tenantId, accountId);
  if (found.kind !== 'passkey') {
    throw new LedgerError(
      found.kind === null ? 'not_set_up' : 'invalid_request',
      found.kind === null
        ? 'the customer has not made this account yet'
        : 'a wallet account adds keys in the wallet',
    );
  }
  return insertRequest(tx, tenantId, found.id, 'add_device', options);
}

/** A passkey account, set up: only one of those gives allowances. */
function passkeyAccount(found: CustomerAccount, what: string): void {
  if (found.kind === null) {
    throw new LedgerError('not_set_up', 'the customer has not made this account yet');
  }
  if (found.kind !== 'passkey') {
    throw new LedgerError(
      'invalid_request',
      `${what} is for passkey accounts: a wallet account approves each payment in its wallet`,
    );
  }
}

/**
 * Asks the customer to give the business an allowance: a rule on their own passkey account with
 * which the business's key `spender` moves up to `amount` at a time, and `perPeriod` in any
 * `periodSeconds`, of one asset, to `destination` only, until they end it (or `validUntil`).
 */
export async function askForAllowance(
  tx: Tx,
  tenantId: string,
  accountId: string,
  params: AskOptions & {
    asset: string;
    amount: bigint;
    /** The amount, unless said. */
    perPeriod?: bigint | null;
    periodSeconds: number;
    destination: string;
    spender: string;
    validUntil?: Date | null;
  },
): Promise<Asked> {
  const found = await getCustomerAccount(tx, tenantId, accountId);
  passkeyAccount(found, 'An allowance');
  const perPeriod = params.perPeriod ?? params.amount;
  if (params.amount <= 0n || params.amount >= 2n ** 127n) {
    throw new LedgerError('invalid_amount', 'amount must be positive');
  }
  if (perPeriod < params.amount || perPeriod >= 2n ** 127n) {
    throw new LedgerError('invalid_amount', 'per_period must be at least the amount');
  }
  if (
    !Number.isInteger(params.periodSeconds) ||
    params.periodSeconds < PERIOD.least ||
    params.periodSeconds > PERIOD.most
  ) {
    throw new LedgerError(
      'invalid_request',
      `period_seconds must be ${PERIOD.least} to ${PERIOD.most}`,
    );
  }
  let spender: string;
  try {
    const parsed = parseAddress(params.spender);
    if (parsed.kind !== 'account') throw new Error('not G');
    spender = parsed.address;
  } catch {
    throw new LedgerError('invalid_request', 'spender must be the G... public key of your key');
  }
  const validUntil = params.validUntil ?? null;
  if (validUntil !== null) {
    const left = (validUntil.getTime() - Date.now()) / 1_000;
    if (!Number.isFinite(left) || left < HOUR || left > ALLOWANCE_ENDS_WITHIN) {
      throw new LedgerError(
        'invalid_request',
        'valid_until must be at least an hour from now, and at most ten years',
      );
    }
  }
  const asset = await resolveAsset(tx, tenantId, params.asset);
  const destination = checkDestination(params.destination, found, asset);
  return insertRequest(tx, tenantId, found.id, 'allowance', params, {
    assetId: asset.id,
    amount: params.amount,
    destination,
    perPeriod,
    periodSeconds: params.periodSeconds,
    spender,
    validUntil,
  });
}

/** Where a payment or an allowance pays to: an address, and not the account or its token. */
function checkDestination(text: string, found: CustomerAccount, asset: Asset): string {
  let base: string;
  try {
    base = parseAddress(text).base;
  } catch {
    throw new LedgerError('invalid_destination', 'destination must be a G, M, C or W address');
  }
  if (base === found.address) {
    throw new LedgerError('invalid_destination', 'destination is the account itself');
  }
  if (base === asset.contract) {
    throw new LedgerError('invalid_destination', 'destination is the token contract itself');
  }
  return text;
}

/** Asks the customer to end an allowance that they gave: to remove its rule from their account. */
export async function askToEndAllowance(
  tx: Tx,
  tenantId: string,
  allowanceId: string,
  options: AskOptions = {},
): Promise<Asked & { allowance: Allowance }> {
  const allowance = await getAllowance(tx, tenantId, allowanceId);
  if (allowance.status !== 'active' || allowance.ruleId === null) {
    throw new LedgerError('request_closed', `this allowance is ${allowance.status}, not active`, {
      status: allowance.status,
    });
  }
  const asked = await insertRequest(tx, tenantId, allowance.accountId, 'end_allowance', options, {
    ruleId: allowance.ruleId,
    allowanceId: allowance.id,
  });
  return { ...asked, allowance };
}

export type AllowanceStatus =
  | 'waiting'
  | 'submitted'
  | 'active'
  | 'ended'
  | 'declined'
  | 'failed'
  | 'cancelled'
  | 'expired';

/**
 * An allowance, as the business sees it: the request that gave it, active once its rule is on the
 * network, and ended once the customer ended it, or its time is up.
 */
export interface Allowance {
  id: string;
  tenantId: string;
  accountId: string;
  accountRef: string;
  status: AllowanceStatus;
  asset: Pick<Asset, 'id' | 'code' | 'issuer' | 'contract' | 'decimals'>;
  /** The most of one transfer. */
  amount: bigint;
  /** The most in any period. */
  perPeriod: bigint;
  periodSeconds: number;
  destination: string;
  spender: string;
  validUntil: Date | null;
  ruleId: number | null;
  txHash: string | null;
  error: string | null;
  returnUrl: string | null;
  /** When it ended: as the customer ended it, or as its time was up. */
  endedAt: Date | null;
  /** The transaction that ended it, if the customer did. */
  endTxHash: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface AllowanceRow extends RequestRow {
  ended_at: Date | null;
  end_tx_hash: string | null;
  over: boolean;
}

const FROM_ALLOWANCES = `${FROM_REQUESTS}
  LEFT JOIN LATERAL (SELECT e.updated_at, e.tx_hash FROM signing_requests e
                      WHERE e.allowance_id = r.id AND e.kind = 'end_allowance'
                        AND e.status = 'confirmed'
                      LIMIT 1) ended ON true`;
const ALLOWANCE = `${REQUEST}, ended.updated_at AS ended_at, ended.tx_hash AS end_tx_hash,
  (r.valid_until IS NOT NULL AND r.valid_until <= now()) AS over`;

function allowanceOf(r: AllowanceRow): Allowance {
  const q = request(r);
  const ended = r.status === 'confirmed' && (r.ended_at !== null || r.over);
  return {
    id: q.id,
    tenantId: q.tenantId,
    accountId: q.accountId,
    accountRef: q.accountRef,
    status: ended ? 'ended' : q.status === 'confirmed' ? 'active' : q.status,
    asset: q.asset!,
    amount: q.amount!,
    perPeriod: q.perPeriod!,
    periodSeconds: q.periodSeconds!,
    destination: q.destination!,
    spender: q.spender!,
    validUntil: q.validUntil,
    ruleId: q.ruleId,
    txHash: q.txHash,
    error: q.error,
    returnUrl: q.returnUrl,
    endedAt: !ended ? null : (r.ended_at ?? q.validUntil),
    endTxHash: r.end_tx_hash,
    expiresAt: q.expiresAt,
    createdAt: q.createdAt,
    updatedAt: q.updatedAt,
  };
}

export async function getAllowance(
  db: Queryable,
  tenantId: string,
  id: string,
): Promise<Allowance> {
  if (!isUuid(id)) throw new LedgerError('request_not_found', 'no such allowance');
  const { rows } = await db.query<AllowanceRow>(
    `SELECT ${ALLOWANCE} FROM ${FROM_ALLOWANCES}
      WHERE r.tenant_id = $1 AND r.id = $2 AND r.kind = 'allowance'`,
    [tenantId, id],
  );
  if (!rows[0]) throw new LedgerError('request_not_found', 'no such allowance');
  return allowanceOf(rows[0]);
}

/** The allowances of an account, newest first. */
export async function listAllowances(
  db: Queryable,
  tenantId: string,
  accountId: string,
  params: { limit: number; before?: string },
): Promise<Allowance[]> {
  const found = await getCustomerAccount(db, tenantId, accountId);
  const { rows } = await db.query<AllowanceRow>(
    `SELECT ${ALLOWANCE} FROM ${FROM_ALLOWANCES}
      WHERE r.tenant_id = $1 AND r.customer_account_id = $2 AND r.kind = 'allowance'
        AND ($3::uuid IS NULL OR (r.created_at, r.id) < (SELECT b.created_at, b.id
                                                          FROM signing_requests b
                                                         WHERE b.tenant_id = $1 AND b.id = $3))
      ORDER BY r.created_at DESC, r.id DESC LIMIT $4`,
    [
      tenantId,
      found.id,
      params.before && isUuid(params.before) ? params.before : null,
      params.limit,
    ],
  );
  return rows.map(allowanceOf);
}

async function insertRequest(
  tx: Queryable,
  tenantId: string,
  accountId: string,
  kind: SigningRequestKind,
  options: AskOptions,
  asked: {
    assetId?: string;
    amount?: bigint;
    destination?: string;
    perPeriod?: bigint;
    periodSeconds?: number;
    spender?: string;
    validUntil?: Date | null;
    ruleId?: number;
    allowanceId?: string;
  } = {},
): Promise<Asked> {
  const lifetime = REQUEST_LIFETIME[kind];
  const seconds = options.expiresIn ?? lifetime.usual;
  if (!Number.isInteger(seconds) || seconds < MINUTE || seconds > lifetime.most) {
    throw new LedgerError(
      'invalid_request',
      `expires_in must be ${MINUTE} to ${lifetime.most} seconds for this request`,
    );
  }
  const returnUrl = options.returnUrl ?? null;
  if (returnUrl !== null) checkReturnUrl(returnUrl);
  const token = randomBytes(32).toString('base64url');
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash, asset_id,
                                   amount, destination, return_url, expires_at, per_period,
                                   period_seconds, spender, valid_until, rule_id, allowance_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9), $10, $11, $12,
             $13, $14, $15)
     RETURNING id`,
    [
      tenantId,
      accountId,
      kind,
      tokenHash(token),
      asked.assetId ?? null,
      asked.amount?.toString() ?? null,
      asked.destination ?? null,
      returnUrl,
      seconds,
      asked.perPeriod?.toString() ?? null,
      asked.periodSeconds ?? null,
      asked.spender ?? null,
      asked.validUntil ?? null,
      asked.ruleId ?? null,
      asked.allowanceId ?? null,
    ],
  );
  return { request: await getSigningRequest(tx, tenantId, rows[0]!.id), token };
}

/** Where the customer goes back to: the business's own https page (or one on this computer). */
function checkReturnUrl(text: string): void {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new LedgerError('invalid_request', 'return_url is not a URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    text.length > 2000 ||
    /\s/.test(text) ||
    url.username !== '' ||
    url.password !== '' ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && local))
  ) {
    throw new LedgerError(
      'invalid_request',
      'return_url must be an https:// URL (or http://localhost), without a user or password',
    );
  }
}

export async function getSigningRequest(
  db: Queryable,
  tenantId: string,
  id: string,
): Promise<SigningRequest> {
  if (!isUuid(id)) throw new LedgerError('request_not_found', 'no such request');
  const { rows } = await db.query<RequestRow>(
    `SELECT ${REQUEST} FROM ${FROM_REQUESTS} WHERE r.tenant_id = $1 AND r.id = $2`,
    [tenantId, id],
  );
  if (!rows[0]) throw new LedgerError('request_not_found', 'no such request');
  return request(rows[0]);
}

/** Newest first. */
export async function listSigningRequests(
  db: Queryable,
  tenantId: string,
  params: { limit: number; before?: string; accountId?: string; kind?: SigningRequestKind },
): Promise<SigningRequest[]> {
  const { rows } = await db.query<RequestRow>(
    `SELECT ${REQUEST} FROM ${FROM_REQUESTS}
      WHERE r.tenant_id = $1
        AND ($2::uuid IS NULL OR (r.created_at, r.id) < (SELECT b.created_at, b.id
                                                          FROM signing_requests b
                                                         WHERE b.tenant_id = $1 AND b.id = $2))
        AND ($3::uuid IS NULL OR r.customer_account_id = $3)
        AND ($4::text IS NULL OR r.kind = $4)
      ORDER BY r.created_at DESC, r.id DESC LIMIT $5`,
    [
      tenantId,
      params.before && isUuid(params.before) ? params.before : null,
      params.accountId && isUuid(params.accountId) ? params.accountId : null,
      params.kind ?? null,
      params.limit,
    ],
  );
  return rows.map(request);
}

/** Calls off a request that still waits. Whatever the customer did already stands. */
export async function cancelSigningRequest(
  tx: Queryable,
  tenantId: string,
  id: string,
): Promise<SigningRequest> {
  const current = await getSigningRequest(tx, tenantId, id);
  const { rowCount } = await tx.query(
    `UPDATE signing_requests SET status = 'cancelled'
      WHERE tenant_id = $1 AND id = $2 AND status = 'waiting' AND expires_at > now()`,
    [tenantId, current.id],
  );
  if (rowCount === 0) {
    const now = await getSigningRequest(tx, tenantId, id);
    throw new LedgerError('request_closed', `this request is ${now.status} already`, {
      status: now.status,
    });
  }
  return getSigningRequest(tx, tenantId, id);
}

// ---------------------------------------------------------------- requests: seeing them through

interface OpenRow extends RequestRow {
  business_name: string;
  challenge: Buffer | null;
  entry: string | null;
  expiration_ledger: number | null;
  a_external_ref: string;
  a_kind: CustomerAccountKind | null;
  a_address: string | null;
  a_muxed_id: string;
  a_set_up_at: Date | null;
  a_created_at: Date;
}

/** The request of a link, for the signing page. Null for a link that is none of ours. */
export async function openSigningRequest(
  db: Queryable,
  token: string,
): Promise<OpenSigningRequest | null> {
  if (!TOKEN.test(token)) return null;
  return readOpen(db, 'r.token_hash = $1', [tokenHash(token)]);
}

/** The same, again, by its ID: to see through what was submitted. */
export async function reopenSigningRequest(
  db: Queryable,
  id: string,
): Promise<OpenSigningRequest | null> {
  if (!isUuid(id)) return null;
  return readOpen(db, 'r.id = $1', [id]);
}

async function readOpen(
  db: Queryable,
  where: string,
  values: unknown[],
): Promise<OpenSigningRequest | null> {
  const { rows } = await db.query<OpenRow>(
    `SELECT ${REQUEST}, t.name AS business_name, r.challenge, r.entry, r.expiration_ledger,
            a.external_ref AS a_external_ref, a.kind AS a_kind, a.address AS a_address,
            a.muxed_id AS a_muxed_id, a.set_up_at AS a_set_up_at, a.created_at AS a_created_at
       FROM ${FROM_REQUESTS}
       JOIN tenants t ON t.id = r.tenant_id
       JOIN customer_accounts a ON a.tenant_id = r.tenant_id AND a.id = r.customer_account_id
      WHERE ${where}`,
    values,
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ...request(r),
    businessName: r.business_name,
    account: account({
      id: r.customer_account_id,
      tenant_id: r.tenant_id,
      external_ref: r.a_external_ref,
      kind: r.a_kind,
      address: r.a_address,
      muxed_id: r.a_muxed_id,
      set_up_at: r.a_set_up_at,
      created_at: r.a_created_at,
    }),
    passkeys: await passkeysOf(db, r.customer_account_id),
    challenge: r.challenge,
    entry: r.entry,
    expirationLedger: r.expiration_ledger,
  };
}

export async function passkeysOf(db: Queryable, accountId: string): Promise<Passkey[]> {
  const { rows } = await db.query<{
    id: string;
    credential_id: Buffer;
    public_key: Buffer;
    key_data: Buffer;
    signer_since: Date | null;
    created_at: Date;
  }>(
    `SELECT id, credential_id, public_key, key_data, signer_since, created_at
       FROM passkeys WHERE customer_account_id = $1 ORDER BY created_at, id`,
    [accountId],
  );
  return rows.map((r) => ({
    id: r.id,
    credentialId: r.credential_id,
    publicKey: r.public_key,
    keyData: r.key_data,
    signerSince: r.signer_since,
    createdAt: r.created_at,
  }));
}

/** What the customer is asked to sign, for a request that still waits. False if it does not. */
export async function prepareSigningRequest(
  db: Queryable,
  id: string,
  prepared: {
    challenge: Uint8Array;
    entry?: string | null;
    expirationLedger?: number | null;
    passkeyId?: string | null;
    /** What the customer pays back of the network fee, if they pay it. */
    networkFee?: bigint | null;
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE signing_requests
        SET challenge = $2, entry = $3, expiration_ledger = $4,
            passkey_id = COALESCE($5, passkey_id), network_fee = $6
      WHERE id = $1 AND status = 'waiting' AND expires_at > now()`,
    [
      id,
      Buffer.from(prepared.challenge),
      prepared.entry ?? null,
      prepared.expirationLedger ?? null,
      prepared.passkeyId ?? null,
      prepared.networkFee?.toString() ?? null,
    ],
  );
  return rowCount === 1;
}

/** A passkey that the customer made on the signing page, of their account. */
export async function addPasskey(
  db: Queryable,
  params: {
    tenantId: string;
    accountId: string;
    credentialId: Uint8Array;
    publicKey: Uint8Array;
    keyData: Uint8Array;
  },
): Promise<string> {
  try {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO passkeys (tenant_id, customer_account_id, credential_id, public_key, key_data)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [
        params.tenantId,
        params.accountId,
        Buffer.from(params.credentialId),
        Buffer.from(params.publicKey),
        Buffer.from(params.keyData),
      ],
    );
    return rows[0]!.id;
  } catch (error) {
    if (pgCode(error) === UNIQUE_VIOLATION) {
      throw new LedgerError('invalid_request', 'this passkey belongs to an account already');
    }
    throw error;
  }
}

/**
 * The customer did their part: what they signed is what will be sent, and nothing else is
 * prepared for this request again. False if it no longer waits.
 */
export async function submitSigningRequest(
  db: Queryable,
  id: string,
  submitted: { entry?: string; txHash?: string | null; passkeyId?: string | null },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE signing_requests
        SET status = 'submitted', entry = COALESCE($2, entry), tx_hash = $3,
            passkey_id = COALESCE($4, passkey_id)
      WHERE id = $1 AND status = 'waiting' AND expires_at > now()`,
    [id, submitted.entry ?? null, submitted.txHash ?? null, submitted.passkeyId ?? null],
  );
  return rowCount === 1;
}

/** Which transaction carries what was submitted, now. */
export async function resubmittedSigningRequest(
  db: Queryable,
  id: string,
  txHash: string,
): Promise<void> {
  await db.query(
    `UPDATE signing_requests SET tx_hash = $2 WHERE id = $1 AND status = 'submitted'`,
    [id, txHash],
  );
}

/**
 * The customer made their account. Reported to the business in the same transaction.
 *
 * @param passkeyId the passkey that it was made with, which signs for it from now on
 */
export async function setUpAccount(
  tx: Tx,
  open: OpenSigningRequest,
  made: { kind: CustomerAccountKind; address: string; passkeyId?: string; txHash?: string | null },
): Promise<CustomerAccount> {
  const { rows } = await tx.query<AccountRow>(
    `UPDATE customer_accounts SET kind = $3, address = $4
      WHERE tenant_id = $1 AND id = $2 AND kind IS NULL RETURNING ${ACCOUNT}`,
    [open.tenantId, open.accountId, made.kind, made.address],
  );
  if (!rows[0]) throw new LedgerError('already_set_up', 'this account was made already');
  if (made.passkeyId !== undefined) await becomesSigner(tx, open.accountId, made.passkeyId);
  await close(tx, open.id, 'confirmed', { passkeyId: made.passkeyId, txHash: made.txHash });
  const set = account(rows[0]);
  await enqueue(tx, open.tenantId, 'account.ready', { account: accountPayload(set) }, open.id);
  return set;
}

/** A payment that the customer signed landed. */
export async function confirmPayment(tx: Tx, open: OpenSigningRequest, txHash: string) {
  await close(tx, open.id, 'confirmed', { txHash });
  await enqueue(
    tx,
    open.tenantId,
    'payment.confirmed',
    { payment: paymentPayload({ ...open, status: 'confirmed', txHash }) },
    open.id,
  );
}

/** A backup device that the customer approved signs for their account now. */
export async function confirmDevice(tx: Tx, open: OpenSigningRequest, txHash: string) {
  if (open.passkeyId === null) throw new Error('no passkey to add');
  await becomesSigner(tx, open.accountId, open.passkeyId);
  await close(tx, open.id, 'confirmed', { txHash });
  const passkeys = (await passkeysOf(tx, open.accountId)).filter((p) => p.signerSince !== null);
  await enqueue(
    tx,
    open.tenantId,
    'device.added',
    { account: accountPayload(open.account), passkeys: passkeys.length },
    open.id,
  );
}

/**
 * An allowance that the customer approved is on the network, as rule `ruleId` of their account.
 * Reported to the business in the same transaction.
 */
export async function confirmAllowance(
  tx: Tx,
  open: OpenSigningRequest,
  txHash: string,
  ruleId: number,
): Promise<Allowance> {
  if (open.kind !== 'allowance') throw new Error('not an allowance');
  await close(tx, open.id, 'confirmed', { txHash, ruleId });
  return reportAllowance(tx, open.tenantId, open.id, 'allowance.active');
}

/** The customer ended an allowance: its rule is gone from their account. */
export async function confirmEndAllowance(
  tx: Tx,
  open: OpenSigningRequest,
  txHash: string,
): Promise<Allowance> {
  if (open.kind !== 'end_allowance' || open.allowanceId === null) {
    throw new Error('not the end of an allowance');
  }
  await close(tx, open.id, 'confirmed', { txHash });
  return reportAllowance(tx, open.tenantId, open.allowanceId, 'allowance.ended');
}

async function reportAllowance(
  tx: Tx,
  tenantId: string,
  allowanceId: string,
  type: 'allowance.active' | 'allowance.ended' | 'allowance.declined' | 'allowance.failed',
): Promise<Allowance> {
  const allowance = await getAllowance(tx, tenantId, allowanceId);
  await enqueue(tx, tenantId, type, { allowance: allowancePayload(allowance) }, allowanceId);
  return allowance;
}

/** What was asked will not happen. A payment or an allowance that fails is reported. */
export async function failSigningRequest(tx: Tx, open: OpenSigningRequest, error: string) {
  const reason = error.slice(0, 1_000);
  await close(tx, open.id, 'failed', { error: reason, from: ['waiting', 'submitted'] });
  if (open.kind === 'allowance')
    await reportAllowance(tx, open.tenantId, open.id, 'allowance.failed');
  if (open.kind === 'payment') {
    await enqueue(
      tx,
      open.tenantId,
      'payment.failed',
      { payment: paymentPayload({ ...open, status: 'failed', error: reason }) },
      open.id,
    );
  }
}

/** The customer said no: to a payment, to an allowance, or to ending one (which then stays). */
export async function declineSigningRequest(tx: Tx, open: OpenSigningRequest) {
  if (open.kind === 'payment') return declinePayment(tx, open);
  if (open.kind !== 'allowance' && open.kind !== 'end_allowance') {
    throw new LedgerError('invalid_request', 'There is nothing to decline here');
  }
  await close(tx, open.id, 'declined', { from: ['waiting'] });
  if (open.kind === 'allowance') {
    await reportAllowance(tx, open.tenantId, open.id, 'allowance.declined');
  }
}

/** The customer said no to a payment. */
export async function declinePayment(tx: Tx, open: OpenSigningRequest) {
  if (open.kind !== 'payment') throw new LedgerError('invalid_request', 'not a payment');
  await close(tx, open.id, 'declined', { from: ['waiting'] });
  await enqueue(
    tx,
    open.tenantId,
    'payment.declined',
    { payment: paymentPayload({ ...open, status: 'declined' }) },
    open.id,
  );
}

async function close(
  tx: Queryable,
  id: string,
  status: 'confirmed' | 'failed' | 'declined',
  how: {
    txHash?: string | null | undefined;
    passkeyId?: string | null | undefined;
    error?: string;
    from?: SigningRequestStatus[];
    /** The rule that a confirmed allowance added. */
    ruleId?: number;
  },
): Promise<void> {
  const { rowCount } = await tx.query(
    `UPDATE signing_requests
        SET status = $2, tx_hash = COALESCE($3, tx_hash), passkey_id = COALESCE($4, passkey_id),
            error = $5, rule_id = COALESCE($7, rule_id)
      WHERE id = $1 AND status = ANY($6)
        AND (status = 'submitted' OR expires_at > now() OR $2 = 'failed')`,
    [
      id,
      status,
      how.txHash ?? null,
      how.passkeyId ?? null,
      how.error ?? null,
      how.from ?? ['waiting', 'submitted'],
      how.ruleId ?? null,
    ],
  );
  if (rowCount !== 1) throw new LedgerError('request_closed', 'this request is closed already');
}

async function becomesSigner(tx: Queryable, accountId: string, passkeyId: string) {
  const { rowCount } = await tx.query(
    `UPDATE passkeys SET signer_since = now()
      WHERE customer_account_id = $1 AND id = $2 AND signer_since IS NULL`,
    [accountId, passkeyId],
  );
  if (rowCount !== 1) throw new Error(`passkey ${passkeyId} is a signer already, or none`);
}

/** Right after the customer made their account, on the same page: a backup device, for an hour. */
export async function askForDeviceAfterSetUp(
  db: Queryable,
  setUp: OpenSigningRequest,
): Promise<string> {
  if (setUp.kind !== 'set_up' || setUp.status !== 'confirmed' || setUp.account.kind !== 'passkey') {
    throw new LedgerError('invalid_request', 'a backup device is added to a passkey account');
  }
  if (Date.now() - setUp.updatedAt.getTime() > DEVICE_AFTER_SET_UP * 1_000) {
    throw new LedgerError(
      'request_closed',
      'ask the business for a link to add a backup device: this one is used up',
    );
  }
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash, expires_at)
     VALUES ($1, $2, 'add_device', $3, now() + make_interval(secs => $4))`,
    [setUp.tenantId, setUp.accountId, tokenHash(token), DEVICE_AFTER_SET_UP],
  );
  return token;
}

/** Writes down that what waited past its time expired. */
export async function expireSigningRequests(db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE signing_requests SET status = 'expired'
      WHERE status = 'waiting' AND expires_at <= now()`,
  );
  return rowCount ?? 0;
}

/** What was submitted and is not seen through yet, oldest first. */
export async function submittedSigningRequests(
  db: Queryable,
  params: { quietFor: number; limit: number },
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM signing_requests
      WHERE status = 'submitted' AND updated_at <= now() - make_interval(secs => $1)
      ORDER BY updated_at LIMIT $2`,
    [params.quietFor, params.limit],
  );
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------- what is reported

export function accountPayload(a: CustomerAccount) {
  return {
    id: a.id,
    external_ref: a.externalRef,
    kind: a.kind,
    address: a.address,
    deposit_address: a.depositAddress,
    muxed_id: a.muxedId.toString(),
    set_up_at: a.setUpAt?.toISOString() ?? null,
  };
}

export function paymentPayload(r: SigningRequest & { account?: CustomerAccount }) {
  return {
    id: r.id,
    account_id: r.accountId,
    ...(r.account && { external_ref: r.account.externalRef, from: r.account.address }),
    asset: r.asset && (r.asset.issuer ? `${r.asset.code}:${r.asset.issuer}` : 'native'),
    amount: r.amount?.toString() ?? null,
    destination: r.destination,
    status: r.status,
    tx_hash: r.txHash,
    error: r.error,
    network_fee: r.networkFee?.toString() ?? null,
  };
}

/** An allowance, as the API and its webhooks show it. */
export function allowancePayload(a: Allowance) {
  return {
    allowance_id: a.id,
    account_id: a.accountId,
    external_ref: a.accountRef,
    status: a.status,
    asset: a.asset.issuer ? `${a.asset.code}:${a.asset.issuer}` : 'native',
    asset_contract: a.asset.contract,
    amount: a.amount.toString(),
    per_period: a.perPeriod.toString(),
    period_seconds: a.periodSeconds,
    destination: a.destination,
    spender: a.spender,
    valid_until: a.validUntil?.toISOString() ?? null,
    rule_id: a.ruleId,
    tx_hash: a.txHash,
    error: a.error,
    ended_at: a.endedAt?.toISOString() ?? null,
    end_tx_hash: a.endTxHash,
    return_url: a.returnUrl,
    expires_at: a.expiresAt.toISOString(),
    created_at: a.createdAt.toISOString(),
    updated_at: a.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------- what arrives

/** Something that arrived in a customer's account, as the chain said. */
export interface AccountDeposit {
  id: string;
  tenantId: string;
  accountId: string;
  externalRef: string;
  address: string;
  asset: Pick<Asset, 'id' | 'code' | 'issuer' | 'contract' | 'decimals'>;
  amount: bigint;
  /** Null when the issuer minted it. */
  from: string | null;
  toMuxedId: bigint | null;
  txHash: string;
  ledger: number;
  closedAt: Date;
  eventId: string;
}

interface DepositRow {
  id: string;
  tenant_id: string;
  customer_account_id: string;
  external_ref: string;
  address: string;
  asset_id: string;
  code: string;
  issuer: string | null;
  contract_c: string;
  decimals: number;
  amount: string;
  from_addr: string | null;
  to_muxed_id: string | null;
  tx_hash: string;
  ledger_seq: string;
  closed_at: Date;
  event_id: string;
}

const DEPOSIT = `d.id, d.tenant_id, d.customer_account_id, a.external_ref, a.address, d.asset_id,
  s.code, s.issuer, s.contract_c, s.decimals, d.amount::text AS amount, d.from_addr,
  d.to_muxed_id::text AS to_muxed_id, d.tx_hash, d.ledger_seq::text AS ledger_seq, d.closed_at,
  d.event_id`;
const FROM_DEPOSITS = `account_deposits d
  JOIN customer_accounts a ON a.tenant_id = d.tenant_id AND a.id = d.customer_account_id
  JOIN assets s ON s.tenant_id = d.tenant_id AND s.id = d.asset_id`;

const deposit = (r: DepositRow): AccountDeposit => ({
  id: r.id,
  tenantId: r.tenant_id,
  accountId: r.customer_account_id,
  externalRef: r.external_ref,
  address: r.address,
  asset: {
    id: r.asset_id,
    code: r.code,
    issuer: r.issuer,
    contract: r.contract_c,
    decimals: r.decimals,
  },
  amount: BigInt(r.amount),
  from: r.from_addr,
  toMuxedId: r.to_muxed_id === null ? null : BigInt(r.to_muxed_id),
  txHash: r.tx_hash,
  ledger: Number(r.ledger_seq),
  closedAt: r.closed_at,
  eventId: r.event_id,
});

/** Newest first. */
export async function listAccountDeposits(
  db: Queryable,
  tenantId: string,
  accountId: string,
  params: { limit: number; before?: string },
): Promise<AccountDeposit[]> {
  const account = await getCustomerAccount(db, tenantId, accountId);
  const { rows } = await db.query<DepositRow>(
    `SELECT ${DEPOSIT} FROM ${FROM_DEPOSITS}
      WHERE d.customer_account_id = $1
        AND ($2::uuid IS NULL OR (d.ledger_seq, d.event_id) < (SELECT b.ledger_seq, b.event_id
                                                              FROM account_deposits b
                                                             WHERE b.customer_account_id = $1
                                                               AND b.id = $2))
      ORDER BY d.ledger_seq DESC, d.event_id DESC LIMIT $3`,
    [account.id, params.before && isUuid(params.before) ? params.before : null, params.limit],
  );
  return rows.map(deposit);
}

export function depositPayload(d: AccountDeposit) {
  return {
    id: d.id,
    account_id: d.accountId,
    external_ref: d.externalRef,
    address: d.address,
    asset: d.asset.issuer ? `${d.asset.code}:${d.asset.issuer}` : 'native',
    asset_contract: d.asset.contract,
    amount: d.amount.toString(),
    from: d.from,
    to_muxed_id: d.toMuxedId?.toString() ?? null,
    tx_hash: d.txHash,
    ledger: d.ledger,
    closed_at: d.closedAt.toISOString(),
  };
}

/** What the chain said arrived somewhere (packages/ingestor: SeenDeposit). */
interface Seen {
  eventId: string;
  contract: string;
  to: string;
  from: string | null;
  amount: bigint;
  toMuxedId: bigint | null;
  txHash: string;
  ledger: number;
  closedAt: Date;
}

/**
 * Where the watch of the chain keeps its position, and what it saw arrive in customers' accounts
 * (packages/ingestor: AccountWatchStore). Whose account an address is, is asked when it is kept.
 */
export function accountWatchStore(db: Database) {
  return {
    async position(): Promise<{ cursor: string; ledger: number }> {
      const { rows } = await db.query<{ cursor: string; ledger_seq: string }>(
        'SELECT cursor, ledger_seq::text AS ledger_seq FROM account_watch WHERE id = 1',
      );
      return { cursor: rows[0]!.cursor, ledger: Number(rows[0]!.ledger_seq) };
    },

    async contracts(): Promise<string[]> {
      const { rows } = await db.query<{ contract_c: string }>(
        `SELECT DISTINCT s.contract_c FROM assets s
          WHERE EXISTS (SELECT 1 FROM customer_accounts a
                         WHERE a.tenant_id = s.tenant_id AND a.address IS NOT NULL)
          ORDER BY 1`,
      );
      return rows.map((r) => r.contract_c);
    },

    async record(
      from: string,
      to: { cursor: string; ledger: number },
      seen: Seen[],
    ): Promise<number> {
      return db.tx(async (tx) => {
        const { rows: at } = await tx.query<{ cursor: string }>(
          'SELECT cursor FROM account_watch WHERE id = 1 FOR UPDATE',
        );
        if (at[0]?.cursor !== from) throw new Error('somebody else moved the watch meanwhile');
        let kept = 0;
        if (seen.length > 0) {
          const { rows: theirs } = await tx.query<{
            id: string;
            tenant_id: string;
            address: string;
            asset_id: string;
            contract_c: string;
          }>(
            `SELECT a.id, a.tenant_id, a.address, s.id AS asset_id, s.contract_c
               FROM customer_accounts a
               JOIN assets s ON s.tenant_id = a.tenant_id
              WHERE a.address = ANY($1) AND s.contract_c = ANY($2)`,
            [[...new Set(seen.map((d) => d.to))], [...new Set(seen.map((d) => d.contract))]],
          );
          for (const d of seen) {
            for (const account of theirs) {
              if (account.address !== d.to || account.contract_c !== d.contract) continue;
              const { rows } = await tx.query<{ id: string }>(
                `INSERT INTO account_deposits (tenant_id, customer_account_id, asset_id, event_id,
                                               amount, from_addr, to_muxed_id, tx_hash,
                                               ledger_seq, closed_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                 ON CONFLICT (customer_account_id, event_id) DO NOTHING RETURNING id`,
                [
                  account.tenant_id,
                  account.id,
                  account.asset_id,
                  d.eventId,
                  d.amount.toString(),
                  d.from,
                  d.toMuxedId?.toString() ?? null,
                  d.txHash,
                  d.ledger,
                  d.closedAt,
                ],
              );
              if (!rows[0]) continue;
              const { rows: made } = await tx.query<DepositRow>(
                `SELECT ${DEPOSIT} FROM ${FROM_DEPOSITS} WHERE d.id = $1`,
                [rows[0].id],
              );
              const kept_ = deposit(made[0]!);
              await enqueue(
                tx,
                kept_.tenantId,
                'deposit.received',
                { deposit: depositPayload(kept_) },
                kept_.id,
              );
              kept += 1;
            }
          }
        }
        await tx.query('UPDATE account_watch SET cursor = $1, ledger_seq = $2 WHERE id = 1', [
          to.cursor,
          to.ledger,
        ]);
        return kept;
      });
    },
  };
}

// ---------------------------------------------------------------- who pays the fees

/** What a fee account's key is sealed to: its business, and nothing else. */
const feeAccountContext = (tenantId: string) => `muxledger fee account\0${tenantId}`;

/** The fee account of a business, as the API shows it: where to send XLM for fees. */
export async function feeAccountOf(
  db: Queryable,
  tenantId: string,
): Promise<{ address: string; createdAt: Date } | null> {
  const { rows } = await db.query<{ public_key: string; created_at: Date }>(
    'SELECT public_key, created_at FROM fee_accounts WHERE tenant_id = $1',
    [tenantId],
  );
  return rows[0] ? { address: rows[0].public_key, createdAt: rows[0].created_at } : null;
}

/** Businesses that have no fee account yet. */
export async function businessesWithoutFeeAccounts(db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT t.id FROM tenants t
      WHERE NOT EXISTS (SELECT 1 FROM fee_accounts f WHERE f.tenant_id = t.id)
      ORDER BY t.id`,
  );
  return rows.map((r) => r.id);
}

/** Keeps the key of a business's fee account, sealed. False if it has one already. */
export async function storeFeeAccount(
  db: Queryable,
  box: SecretBox,
  key: { tenantId: string; publicKey: string; secret: string },
): Promise<boolean> {
  if (!/^G[A-Z2-7]{55}$/.test(key.publicKey) || !/^S[A-Z2-7]{55}$/.test(key.secret)) {
    throw new LedgerError('invalid_request', 'not a Stellar key pair');
  }
  const { rowCount } = await db.query(
    `INSERT INTO fee_accounts (tenant_id, public_key, sealed) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [
      key.tenantId,
      key.publicKey,
      box.seal(Buffer.from(key.secret, 'utf8'), feeAccountContext(key.tenantId)),
    ],
  );
  return rowCount === 1;
}

/** The key of a business's fee account, for whoever pays its customers' fees. */
export async function openFeeAccount(
  db: Queryable,
  box: SecretBox,
  tenantId: string,
): Promise<{ publicKey: string; secret: string } | null> {
  const { rows } = await db.query<{ public_key: string; sealed: Buffer }>(
    'SELECT public_key, sealed FROM fee_accounts WHERE tenant_id = $1',
    [tenantId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    publicKey: row.public_key,
    secret: box.open(row.sealed, feeAccountContext(tenantId)).toString('utf8'),
  };
}

// ---------------------------------------------------------------- who pays the network fees

export type FeesPaidBy = 'business' | 'customer';

/**
 * Who pays the network fees of what a business's customers pay out. The business, unless it
 * chose otherwise; making accounts and adding devices it pays either way.
 */
export async function networkFeesPaidBy(db: Queryable, tenantId: string): Promise<FeesPaidBy> {
  const { rows } = await db.query<{ paid_by: FeesPaidBy }>(
    'SELECT paid_by FROM network_fees WHERE tenant_id = $1',
    [tenantId],
  );
  return rows[0]?.paid_by ?? 'business';
}

export async function setNetworkFeesPaidBy(
  tx: Queryable,
  tenantId: string,
  paidBy: FeesPaidBy,
  actor: string,
): Promise<FeesPaidBy> {
  if (paidBy !== 'business' && paidBy !== 'customer') {
    throw new LedgerError('invalid_request', 'paid_by is business or customer');
  }
  await tx.query(
    `INSERT INTO network_fees (tenant_id, paid_by) VALUES ($1, $2)
     ON CONFLICT (tenant_id) DO UPDATE SET paid_by = EXCLUDED.paid_by`,
    [tenantId, paidBy],
  );
  await tx.query(
    `INSERT INTO audit_log (tenant_id, actor, action, target, detail)
     VALUES ($1, $2, 'network_fees.set', $3, $4)`,
    [tenantId, actor, tenantId, JSON.stringify({ paid_by: paidBy })],
  );
  return paidBy;
}
