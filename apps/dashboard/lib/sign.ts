import 'server-only';
import { headers } from 'next/headers';

/**
 * The signing service: where customers make accounts that only they control, and approve what is
 * asked of them. Only this server talks to it, with a token of its own; the browser never does.
 * Passkeys never leave the customer's device, and wallets keep their own keys: what comes from the
 * browser is a signature, and the signing service checks every one.
 */

/** An allowance: what a business's key may take from the account, to one address. */
export interface AllowanceView {
  asset: { code: string; issuer: string | null; decimals: number };
  amount: string;
  per_period: string;
  period_seconds: number;
  destination: string;
  spender: string;
  valid_until: string | null;
  rule_id: number | null;
  status:
    | 'waiting'
    | 'submitted'
    | 'active'
    | 'ended'
    | 'declined'
    | 'failed'
    | 'cancelled'
    | 'expired';
  verifier: string | null;
  policy: string | null;
}

export interface RequestView {
  kind: 'set_up' | 'payment' | 'add_device' | 'allowance' | 'end_allowance';
  status: 'waiting' | 'submitted' | 'confirmed' | 'failed' | 'declined' | 'cancelled' | 'expired';
  business: string;
  expires_at: string;
  return_url: string | null;
  account: {
    kind: 'passkey' | 'wallet' | null;
    address: string | null;
    /** Where they are paid: W... (M... for a wallet), their account with their number. */
    deposit_address: string | null;
    devices: number;
  };
  payment: {
    asset: { code: string; issuer: string | null; decimals: number };
    amount: string;
    destination: string;
    balance: string | null;
    network_fee: { paid_by: 'business' | 'customer'; amount: string | null };
  } | null;
  /** Of an allowance, and of its end: the allowance. */
  allowance: AllowanceView | null;
  tx_hash: string | null;
  error: string | null;
}

export interface PasskeyOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; display_name: string };
  exclude: string[];
}

/**
 * What the customer signs. A passkey signs the challenge, the digest of the entry: the page checks
 * that the entry is what it shows before it asks the passkey (lib/sign-check.ts).
 */
export type ApprovalOptions =
  | { method: 'passkey'; challenge: string; entry: string; rp_id: string; allow: string[] }
  | { method: 'wallet'; transaction: string; network_passphrase: string; address: string };

export class SignError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The secret of a link, as the signing service makes them. */
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function signingEnabled(): boolean {
  return Boolean(process.env['SIGN_URL'] && process.env['SIGN_TOKEN']);
}

/** The network that accounts are on, for the page to say. */
export function networkPassphrase(): string {
  return process.env['STELLAR_NETWORK_PASSPHRASE'] ?? 'Test SDF Network ; September 2015';
}

async function clientIp(): Promise<string | null> {
  const forwarded = (await headers()).get('x-forwarded-for');
  // (The last is the one the proxy in front of this server added.)
  return forwarded?.split(',').at(-1)?.trim() || null;
}

/** Asks the signing service, for the customer at the screen. */
export async function signCall<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const url = process.env['SIGN_URL'];
  const token = process.env['SIGN_TOKEN'];
  if (!url || !token) throw new SignError(503, 'unavailable', 'The signing page is off.');
  if (typeof body['token'] !== 'string' || !TOKEN.test(body['token'])) {
    throw new SignError(404, 'request_not_found', 'This link is not one of ours.');
  }
  const ip = await clientIp();
  const response = await fetch(new URL(path, url), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(ip && { 'x-client-ip': ip }),
    },
    body: JSON.stringify(body),
    cache: 'no-store',
    // Making an account, or sending a payment, takes a few ledgers.
    signal: AbortSignal.timeout(110_000),
  });
  const answer = (await response.json().catch(() => null)) as
    | (T & { error?: undefined })
    | { error: { code: string; message: string } }
    | null;
  if (!response.ok || answer === null || (answer as { error?: unknown }).error) {
    const error = (answer as { error?: { code: string; message: string } } | null)?.error;
    throw new SignError(
      response.status,
      error?.code ?? 'internal',
      error?.message ?? 'Something went wrong on our side. Try again in a moment.',
    );
  }
  return answer as T;
}

/** What the page shows. Null for a link that is none of ours. */
export async function viewRequest(token: string): Promise<RequestView | null> {
  if (!TOKEN.test(token)) return null;
  try {
    return await signCall<RequestView>('/v1/view', { token });
  } catch (error) {
    if (error instanceof SignError && error.status === 404) return null;
    throw error;
  }
}
