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

/**
 * Who is signed in. With an API key, that key. A developer who signed in with a wallet has their
 * session at onboarding, and an API key once they open one of their businesses.
 */
export interface DeveloperSession {
  session: string;
  address: string;
  /** Reads and decides requests for an invitation. (Onboarding checks it, every time.) */
  admin?: boolean;
}

interface Session {
  apiKey?: string;
  developer?: DeveloperSession;
  expires: number;
}

async function read(): Promise<Session | null> {
  const cookie = (await cookies()).get(cookieName())?.value;
  const text = cookie && open(cookie);
  if (!text) return null;
  const session = JSON.parse(text) as Session;
  return session.expires > Date.now() ? session : null;
}

async function write(session: Omit<Session, 'expires'>, expires?: number): Promise<void> {
  const until = expires ?? Date.now() + HOURS * 3_600_000;
  (await cookies()).set(cookieName(), seal(JSON.stringify({ ...session, expires: until })), {
    httpOnly: true,
    sameSite: 'strict',
    secure: !insecure(),
    path: '/',
    maxAge: Math.max(0, Math.floor((until - Date.now()) / 1_000)),
  });
}

/** Signed in with an API key. */
export async function startSession(apiKey: string): Promise<void> {
  await write({ apiKey });
}

/** Signed in with a wallet, until onboarding's session ends or the dashboard's does. */
export async function startDeveloperSession(developer: {
  session: string;
  address: string;
  admin: boolean;
  expiresAt: Date;
}): Promise<void> {
  await write(
    {
      developer: {
        session: developer.session,
        address: developer.address,
        ...(developer.admin && { admin: true }),
      },
    },
    Math.min(developer.expiresAt.getTime(), Date.now() + HOURS * 3_600_000),
  );
}

/** A developer opens one of their businesses: its pages, with a key that runs out. */
export async function openBusiness(apiKey: string): Promise<void> {
  const session = await read();
  if (!session?.developer) throw new Error('nobody signed in with a wallet');
  await write({ developer: session.developer, apiKey }, session.expires);
}

export async function endSession(): Promise<void> {
  (await cookies()).delete({ name: cookieName(), path: '/', secure: !insecure() });
}

/** Who is signed in, if anybody. Expiry is enforced here, not by the browser. */
export async function currentSession(): Promise<Omit<Session, 'expires'> | null> {
  return read();
}

/** The developer who signed in with a wallet, if any. */
export async function developerSession(): Promise<DeveloperSession | null> {
  return (await read())?.developer ?? null;
}
