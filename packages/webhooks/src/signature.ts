import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-muxledger-signature';

/**
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`, with one `v1` per secret while a
 * secret is being rotated.
 */
export function signWebhook(body: string, secrets: Uint8Array[], unixSeconds: number): string {
  const signatures = secrets.map((secret) => `v1=${hmac(secret, unixSeconds, body)}`);
  return [`t=${unixSeconds}`, ...signatures].join(',');
}

export function verifyWebhook(params: {
  body: string;
  header: string;
  secret: Uint8Array;
  /** Reject timestamps further away than this, so a captured request cannot be replayed later. */
  toleranceSeconds?: number;
  now?: number;
}): boolean {
  const { body, header, secret, toleranceSeconds = 300, now = Date.now() / 1_000 } = params;
  const parts = header.split(',').map((part) => part.trim().split('=', 2) as [string, string?]);
  const timestamp = Number(parts.find(([key]) => key === 't')?.[1]);
  if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(hmac(secret, timestamp, body), 'hex');
  return parts.some(([key, value]) => {
    if (key !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

function hmac(secret: Uint8Array, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}
