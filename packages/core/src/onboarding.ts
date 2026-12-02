import { randomBytes, randomInt } from 'node:crypto';
import { verifySignedMessage } from '@muxledger/stellar';
import { createApiKey, listApiKeys, type Scope } from './api-keys.js';
import { type SecretBox, sha256 } from './crypto.js';
import type { Queryable } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { secretContext } from './tenants.js';

/**
 * Developers sign in to the dashboard with a Stellar wallet, and run businesses of their own:
 * made here, with a pooled account whose owner is their wallet. Nobody is asked for a secret key.
 */

export const developerActor = (developerId: string) => `developer:${developerId}`;

const ADDRESS = /^G[A-Z2-7]{55}$/;
const CHALLENGE_TTL_MS = 5 * 60_000;
/** Letters and digits that cannot be mistaken for each other when read out. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface Developer {
  id: string;
  address: string;
}

// ---------------------------------------------------------------- invitations

/** `MUX-` and four groups of four: 80 random bits. Only its hash is kept. */
export async function createInvitation(
  db: Queryable,
  params: { uses: number; days: number; note?: string },
): Promise<{ id: string; code: string; expiresAt: Date }> {
  if (!Number.isInteger(params.uses) || params.uses < 1 || params.uses > 100_000) {
    throw new LedgerError('invalid_request', 'an invitation is good for 1 to 100,000 sign-ups');
  }
  if (!Number.isInteger(params.days) || params.days < 1 || params.days > 366) {
    throw new LedgerError('invalid_request', 'an invitation is good for 1 to 366 days');
  }
  const symbols = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const code = `MUX-${symbols.match(/.{4}/g)!.join('-')}`;
  const id = uuid();
  const { rows } = await db.query<{ expires_at: Date }>(
    `INSERT INTO invitations (id, code_hash, note, uses_left, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5)) RETURNING expires_at`,
    [id, invitationHash(code), params.note ?? '', params.uses, params.days],
  );
  return { id, code, expiresAt: rows[0]!.expires_at };
}

export async function listInvitations(db: Queryable) {
  const { rows } = await db.query<{
    id: string;
    note: string;
    uses_left: number;
    expires_at: Date;
    created_at: Date;
    developers: number;
  }>(
    `SELECT i.id, i.note, i.uses_left, i.expires_at, i.created_at,
            (SELECT count(*)::int FROM developers d WHERE d.invitation_id = i.id) AS developers
       FROM invitations i ORDER BY i.created_at`,
  );
  return rows;
}

/** However it was typed: lower case, spaces, with or without the dashes and the `MUX`. */
function invitationHash(code: string): Buffer {
  const plain = code
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^MUX/, '');
  return sha256(`invitation:${plain}`);
}

// ---------------------------------------------------------------- sign-in

/** What the wallet shows its owner, and signs. */
export function signInMessage(address: string, nonce: string, expiresAt: Date): string {
  return [
    'Sign in to the MuxLedger dashboard.',
    '',
    `Account: ${address}`,
    `Nonce: ${nonce}`,
    `Valid until: ${expiresAt.toISOString()}`,
    '',
    'This does not send a transaction or cost anything.',
  ].join('\n');
}

/** A message for the wallet of `address` to sign, good once, for five minutes. */
export async function startSignIn(
  db: Queryable,
  address: string,
): Promise<{ nonce: string; message: string; expiresAt: Date }> {
  if (!ADDRESS.test(address)) {
    throw new LedgerError('invalid_request', 'a Stellar account address starts with G');
  }
  const nonce = randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  const message = signInMessage(address, nonce, expiresAt);
  await db.query(
    `INSERT INTO sign_in_challenges (nonce, address, message, expires_at) VALUES ($1, $2, $3, $4)`,
    [nonce, address, message, expiresAt],
  );
  return { nonce, message, expiresAt };
}

/**
 * Who signed. A newcomer needs an invitation, which is used up by one. The challenge is spent
 * whether or not the signature is right, so it cannot be tried again.
 */
export async function finishSignIn(
  db: Queryable,
  params: { nonce: string; signature: Uint8Array; invitation?: string | null },
): Promise<{ developer: Developer; created: boolean }> {
  const { rows } = await db.query<{ address: string; message: string }>(
    `UPDATE sign_in_challenges SET used_at = now()
      WHERE nonce = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING address, message`,
    [params.nonce],
  );
  const challenge = rows[0];
  if (!challenge) {
    throw new LedgerError('unauthorized', 'this sign-in has expired or was used; start again');
  }
  if (!verifySignedMessage(challenge.address, challenge.message, params.signature)) {
    throw new LedgerError('unauthorized', 'the signature is not of this account');
  }
  const { rows: known } = await db.query<Developer>(
    `UPDATE developers SET last_seen_at = now() WHERE address = $1 RETURNING id, address`,
    [challenge.address],
  );
  if (known[0]) return { developer: known[0], created: false };

  if (!params.invitation) {
    throw new LedgerError(
      'invitation_required',
      'this account is new here: an invitation is needed',
    );
  }
  const { rows: used } = await db.query<{ id: string }>(
    `UPDATE invitations SET uses_left = uses_left - 1
      WHERE code_hash = $1 AND uses_left > 0 AND expires_at > now() RETURNING id`,
    [invitationHash(params.invitation)],
  );
  if (!used[0]) {
    throw new LedgerError('invitation_invalid', 'this invitation is not valid, or used up');
  }
  const id = uuid();
  await db.query(
    `INSERT INTO developers (id, address, invitation_id, last_seen_at) VALUES ($1, $2, $3, now())`,
    [id, challenge.address, used[0].id],
  );
  return { developer: { id, address: challenge.address }, created: true };
}

/** Challenges that ran out more than an hour ago are of no use to anybody. */
export async function pruneChallenges(db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM sign_in_challenges WHERE expires_at < now() - interval '1 hour 1 minute'`,
  );
  return rowCount ?? 0;
}

export async function getDeveloper(db: Queryable, id: string): Promise<Developer | null> {
  const { rows } = await db.query<Developer>('SELECT id, address FROM developers WHERE id = $1', [
    id,
  ]);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------- businesses

export interface Business {
  tenantId: string;
  name: string;
  account: string;
  createdAt: Date;
}

export async function businessesOf(db: Queryable, developerId: string): Promise<Business[]> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    account_c: string;
    created_at: Date;
  }>(
    `SELECT t.id, t.name, t.account_c, m.created_at
       FROM memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE m.developer_id = $1 ORDER BY m.created_at`,
    [developerId],
  );
  return rows.map((r) => ({
    tenantId: r.id,
    name: r.name,
    account: r.account_c,
    createdAt: r.created_at,
  }));
}

/** Throws unless the developer runs the business. Somebody else's looks like none at all. */
export async function assertRuns(
  db: Queryable,
  developerId: string,
  tenantId: string,
): Promise<void> {
  const { rowCount } = await db.query(
    'SELECT 1 FROM memberships WHERE tenant_id = $1 AND developer_id = $2',
    [tenantId, developerId],
  );
  if (!rowCount) throw new LedgerError('not_found', 'no such business');
}

/** In the transaction that made the business. */
export async function addMembership(
  db: Queryable,
  developerId: string,
  tenantId: string,
): Promise<void> {
  await db.query('INSERT INTO memberships (tenant_id, developer_id) VALUES ($1, $2)', [
    tenantId,
    developerId,
  ]);
}

// ---------------------------------------------------------------- payout keys

const operatorKeyContext = (id: string) => `operator-key:${id}`;

/**
 * Keeps the payout key of a business made here, sealed. It returns what the business refers to it
 * by: `sealed:<id>`.
 */
export async function storeOperatorKey(
  db: Queryable,
  box: SecretBox,
  key: { publicKey: string; secret: string },
): Promise<{ id: string; ref: string }> {
  if (!ADDRESS.test(key.publicKey) || !/^S[A-Z2-7]{55}$/.test(key.secret)) {
    throw new LedgerError('invalid_request', 'not a Stellar key pair');
  }
  const id = uuid();
  await db.query('INSERT INTO operator_keys (id, public_key, sealed) VALUES ($1, $2, $3)', [
    id,
    key.publicKey,
    box.seal(Buffer.from(key.secret, 'utf8'), operatorKeyContext(id)),
  ]);
  return { id, ref: `sealed:${id}` };
}

/** For whoever signs payouts. */
export async function openOperatorKey(
  db: Queryable,
  box: SecretBox,
  id: string,
): Promise<{ publicKey: string; secret: string }> {
  const { rows } = await db.query<{ public_key: string; sealed: Buffer }>(
    'SELECT public_key, sealed FROM operator_keys WHERE id = $1',
    [id],
  );
  const row = rows[0];
  if (!row) throw new LedgerError('not_found', `no payout key ${id}`);
  return {
    publicKey: row.public_key,
    secret: box.open(row.sealed, operatorKeyContext(id)).toString('utf8'),
  };
}

// ---------------------------------------------------------------- keys and webhooks

export async function businessKeys(db: Queryable, developerId: string, tenantId: string) {
  await assertRuns(db, developerId, tenantId);
  return listApiKeys(db, tenantId);
}

export async function createBusinessKey(
  db: Queryable,
  developerId: string,
  tenantId: string,
  params: { name: string; scopes: Scope[]; expiresAt?: Date | null },
): Promise<{ id: string; key: string }> {
  await assertRuns(db, developerId, tenantId);
  const name = params.name.trim();
  if (name.length < 1 || name.length > 100) {
    throw new LedgerError('invalid_request', 'a key needs a name of up to 100 characters');
  }
  return createApiKey(db, { ...params, name, tenantId, actor: developerActor(developerId) });
}

export async function revokeBusinessKey(
  db: Queryable,
  developerId: string,
  tenantId: string,
  keyId: string,
): Promise<boolean> {
  await assertRuns(db, developerId, tenantId);
  if (!isUuid(keyId)) return false;
  const { rows } = await db.query<{ revoked: boolean }>(
    'SELECT hosted_revoke_api_key($1, $2, $3) AS revoked',
    [tenantId, developerId, keyId],
  );
  return rows[0]!.revoked;
}

export async function businessWebhook(
  db: Queryable,
  developerId: string,
  tenantId: string,
): Promise<{ url: string | null }> {
  await assertRuns(db, developerId, tenantId);
  const { rows } = await db.query<{ webhook_url: string | null }>(
    'SELECT webhook_url FROM tenants WHERE id = $1',
    [tenantId],
  );
  return { url: rows[0]?.webhook_url ?? null };
}

/**
 * Sets where the webhooks go (`url`), or only issues a new secret (no `url`). The old secret keeps
 * signing for `overlapHours`.
 *
 * @returns the new secret, which is not shown again
 */
export async function setBusinessWebhook(
  db: Queryable,
  box: SecretBox,
  developerId: string,
  tenantId: string,
  params: { url?: string | null; overlapHours?: number },
): Promise<string> {
  await assertRuns(db, developerId, tenantId);
  const secret = randomBytes(32);
  await db.query('SELECT hosted_set_webhook($1, $2, $3, $4, $5, $6)', [
    tenantId,
    developerId,
    params.url !== undefined,
    params.url ?? null,
    box.seal(secret, secretContext(tenantId)),
    params.overlapHours ?? 24,
  ]);
  return `whsec_${secret.toString('base64url')}`;
}
