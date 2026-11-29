import 'server-only';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { cookies } from 'next/headers';

/**
 * The API key lives in an encrypted, HttpOnly cookie. It is never sent to the browser in
 * a form that scripts could read.
 */
const HOURS = 8;

/** Only for running without TLS on a local machine. */
const insecure = () => process.env['DASHBOARD_INSECURE_COOKIE'] === 'true';
/** With this prefix, browsers refuse a cookie that another host of the domain has set. */
const cookieName = () => (insecure() ? 'mxl_session' : '__Host-mxl_session');

function key(): Buffer {
  const secret = process.env['DASHBOARD_SECRET'];
  if (!secret || secret.length < 32) {
    throw new Error('DASHBOARD_SECRET must be set to at least 32 random characters');
  }
  return createHash('sha256').update(secret).digest();
}

function seal(text: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
}

function open(sealed: string): string | null {
  try {
    const data = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export async function startSession(apiKey: string): Promise<void> {
  const expires = Date.now() + HOURS * 3_600_000;
  (await cookies()).set(cookieName(), seal(JSON.stringify({ apiKey, expires })), {
    httpOnly: true,
    sameSite: 'strict',
    secure: !insecure(),
    path: '/',
    maxAge: HOURS * 3_600,
  });
}

export async function endSession(): Promise<void> {
  (await cookies()).delete({ name: cookieName(), path: '/', secure: !insecure() });
}

/** The signed-in API key, if any. Expiry is enforced here, not by the browser. */
export async function sessionKey(): Promise<string | null> {
  const cookie = (await cookies()).get(cookieName())?.value;
  const text = cookie && open(cookie);
  if (!text) return null;
  const { apiKey, expires } = JSON.parse(text) as { apiKey: string; expires: number };
  return expires > Date.now() ? apiKey : null;
}
