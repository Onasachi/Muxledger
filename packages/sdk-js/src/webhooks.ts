import type { WebhookEvent } from './types.js';

export class WebhookVerificationError extends Error {
  override readonly name = 'WebhookVerificationError';
}

/**
 * Verifies a webhook and returns its event. Throws if it is not authentic.
 *
 * Pass the body exactly as received. Parsing and re-serialising it first changes the
 * bytes that were signed.
 */
export async function verifyWebhook(params: {
  /** Raw request body. */
  body: string;
  /** The `X-MuxLedger-Signature` header. */
  signature: string | null | undefined;
  /** `whsec_...` */
  secret: string;
  /** How old a delivery may be, in seconds. */
  toleranceSeconds?: number;
  now?: number;
}): Promise<WebhookEvent> {
  const { body, signature, secret, toleranceSeconds = 300, now = Date.now() / 1_000 } = params;
  const fields = (signature ?? '').split(',').map((part) => part.trim().split('=', 2));
  const timestamp = fields.find(([key]) => key === 't')?.[1] ?? '';
  if (!/^\d{1,12}$/.test(timestamp)) throw new WebhookVerificationError('no timestamp');
  if (Math.abs(now - Number(timestamp)) > toleranceSeconds) {
    throw new WebhookVerificationError('timestamp is outside the tolerance');
  }

  const key = await crypto.subtle.importKey(
    'raw',
    decodeSecret(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signed = new TextEncoder().encode(`${timestamp}.${body}`);
  for (const [name, value] of fields) {
    if (name !== 'v1' || !/^[0-9a-f]{64}$/.test(value ?? '')) continue;
    // `subtle.verify` compares in constant time.
    if (await crypto.subtle.verify('HMAC', key, decodeHex(value!), signed)) {
      return JSON.parse(body) as WebhookEvent;
    }
  }
  throw new WebhookVerificationError('no matching signature');
}

function decodeSecret(secret: string): Uint8Array<ArrayBuffer> {
  if (!secret.startsWith('whsec_'))
    throw new WebhookVerificationError('secret must start with whsec_');
  const base64 = secret.slice(6).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function decodeHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}
