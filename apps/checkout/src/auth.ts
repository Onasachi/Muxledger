import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  length: number,
) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 32)).toString('hex')}`;
}

/** Takes as long for somebody who does not exist. */
export async function checkPassword(password: string, stored: string | undefined) {
  const [salt = '', hash = ''] = (stored ?? `${'00'.repeat(16)}:${'00'.repeat(32)}`).split(':');
  const derived = await derive(password, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(derived, Buffer.from(hash, 'hex')) && stored !== undefined;
}

const sign = (secret: string, text: string) =>
  createHmac('sha256', secret).update(text).digest('base64url');

/** Says who somebody is, until when, and that we said so. */
export function makeSession(secret: string, userId: string, until: number): string {
  const text = `${userId}.${until}`;
  return `${text}.${sign(secret, text)}`;
}

export function readSession(secret: string, token: string, now = Date.now()): string | null {
  const [userId, until, signature] = token.split('.');
  if (!userId || !until || !signature) return null;
  const expected = Buffer.from(sign(secret, `${userId}.${until}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return Number(until) > now ? userId : null;
}

/** So many per while, and who. */
export class Limiter {
  readonly #entries = new Map<string, { count: number; until: number }>();

  /** False if that was too many. */
  take(key: string, max: number, windowMs: number, now = Date.now()): boolean {
    if (this.#entries.size > 10_000) {
      for (const [k, e] of this.#entries) if (e.until <= now) this.#entries.delete(k);
    }
    const entry = this.#entries.get(key);
    if (!entry || entry.until <= now) {
      this.#entries.set(key, { count: 1, until: now + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  }
}
