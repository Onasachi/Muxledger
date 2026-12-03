import { createHash, randomBytes } from 'node:crypto';
import { parseAddress } from '@muxledger/stellar';
import { type Asset, resolveAsset } from './assets.js';
import { pgCode, type Queryable, type Tx, UNIQUE_VIOLATION } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid } from './ids.js';
import { enqueue } from './outbox.js';

/**
 * Accounts that customers hold themselves.
 *
 * A business asks for a customer's account and gets a link to the signing page, where the customer
 * makes it: with a passkey (a smart account that only their passkeys control) or with their own
 * wallet. A business asks for payments in the same way, and the customer approves each one there.
 * The API asks; the signing service sees through what the customer did. Neither moves anything
 * without the customer.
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
  setUpAt: Date | null;
  createdAt: Date;
}

export type SigningRequestKind = 'set_up' | 'payment' | 'add_device';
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
  kind: SigningRequestKind;
  /** One that still waits past its time has expired, whether or not that was written down. */
  status: SigningRequestStatus;
  /** Of a payment. */
  asset: Pick<Asset, 'id' | 'code' | 'issuer' | 'contract' | 'decimals'> | null;
  amount: bigint | null;
  destination: string | null;
  returnUrl: string | null;
  passkeyId: string | null;
  txHash: string | null;
  error: string | null;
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
};
/** A backup device that the signing page asks for, right after the account was made. */
const DEVICE_AFTER_SET_UP = HOUR;

// ---------------------------------------------------------------- accounts

interface AccountRow {
  id: string;
  tenant_id: string;
  external_ref: string;
  kind: CustomerAccountKind | null;
  address: string | null;
  set_up_at: Date | null;
  created_at: Date;
}

const ACCOUNT = 'id, tenant_id, external_ref, kind, address, set_up_at, created_at';

const account = (r: AccountRow): CustomerAccount => ({
  id: r.id,
  tenantId: r.tenant_id,
  externalRef: r.external_ref,
  kind: r.kind,
  address: r.address,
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
  const { rows } = await tx.query<AccountRow>(
    `INSERT INTO customer_accounts (tenant_id, external_ref) VALUES ($1, $2)
     ON CONFLICT (tenant_id, external_ref) DO NOTHING RETURNING ${ACCOUNT}`,
    [tenantId, externalRef],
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
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

const REQUEST = `r.id, r.tenant_id, r.customer_account_id, r.kind,
  CASE WHEN r.status = 'waiting' AND r.expires_at <= now() THEN 'expired' ELSE r.status END
    AS status,
  r.asset_id, s.code AS asset_code, s.issuer AS asset_issuer, s.contract_c AS asset_contract,
  s.decimals AS asset_decimals, r.amount::text AS amount, r.destination, r.return_url,
  r.passkey_id, r.tx_hash, r.error, r.expires_at, r.created_at, r.updated_at`;
const FROM_REQUESTS = `signing_requests r
  LEFT JOIN assets s ON s.tenant_id = r.tenant_id AND s.id = r.asset_id`;

const request = (r: RequestRow): SigningRequest => ({
  id: r.id,
  tenantId: r.tenant_id,
  accountId: r.customer_account_id,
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
  let base: string;
  try {
    base = parseAddress(params.destination).base;
  } catch {
    throw new LedgerError('invalid_destination', 'destination must be a G, M, C or W address');
  }
  if (base === found.address) {
    throw new LedgerError('invalid_destination', 'destination is the account itself');
  }
  if (base === asset.contract) {
    throw new LedgerError('invalid_destination', 'destination is the token contract itself');
  }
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

async function insertRequest(
  tx: Queryable,
  tenantId: string,
  accountId: string,
  kind: SigningRequestKind,
  options: AskOptions,
  payment?: { assetId: string; amount: bigint; destination: string },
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
                                   amount, destination, return_url, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
     RETURNING id`,
    [
      tenantId,
      accountId,
      kind,
      tokenHash(token),
      payment?.assetId ?? null,
      payment?.amount.toString() ?? null,
      payment?.destination ?? null,
      returnUrl,
      seconds,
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
            a.set_up_at AS a_set_up_at, a.created_at AS a_created_at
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
  },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE signing_requests
        SET challenge = $2, entry = $3, expiration_ledger = $4,
            passkey_id = COALESCE($5, passkey_id)
      WHERE id = $1 AND status = 'waiting' AND expires_at > now()`,
    [
      id,
      Buffer.from(prepared.challenge),
      prepared.entry ?? null,
      prepared.expirationLedger ?? null,
      prepared.passkeyId ?? null,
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

/** What was asked will not happen. A payment that fails is reported. */
export async function failSigningRequest(tx: Tx, open: OpenSigningRequest, error: string) {
  const reason = error.slice(0, 1_000);
  await close(tx, open.id, 'failed', { error: reason, from: ['waiting', 'submitted'] });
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
  },
): Promise<void> {
  const { rowCount } = await tx.query(
    `UPDATE signing_requests
        SET status = $2, tx_hash = COALESCE($3, tx_hash), passkey_id = COALESCE($4, passkey_id),
            error = $5
      WHERE id = $1 AND status = ANY($6)
        AND (status = 'submitted' OR expires_at > now() OR $2 = 'failed')`,
    [
      id,
      status,
      how.txHash ?? null,
      how.passkeyId ?? null,
      how.error ?? null,
      how.from ?? ['waiting', 'submitted'],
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
  };
}
