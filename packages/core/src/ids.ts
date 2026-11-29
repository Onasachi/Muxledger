import { createHash, randomBytes } from 'node:crypto';

/** UUIDv7: time-ordered, so primary keys stay index-friendly. */
export function uuid(now = Date.now()): string {
  const b = randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = 0x70 | (b[6]! & 0x0f);
  b[8] = 0x80 | (b[8]! & 0x3f);
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Of something that has an identity of its own: the same whenever it is asked for. */
export function derivedUuid(...identity: string[]): string {
  const b = createHash('sha256').update(identity.join('\0')).digest();
  b[6] = 0x80 | (b[6]! & 0x0f);
  b[8] = 0x80 | (b[8]! & 0x3f);
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Webhook event ID: `evt_` and a ULID. */
export function eventId(now = Date.now()): string {
  let time = '';
  for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time;
  return `evt_${time}${crockford(randomBytes(16))}`;
}

/**
 * Webhook event ID of something that has an identity of its own. A database that was
 * restored reports it again, and receivers have to recognise it.
 */
export function derivedEventId(...identity: string[]): string {
  return `evt_${crockford(createHash('sha256').update(identity.join('\0')).digest().subarray(0, 26))}`;
}

const crockford = (bytes: Uint8Array) => Array.from(bytes, (b) => CROCKFORD[b & 31]).join('');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(text: string): boolean {
  return UUID.test(text);
}
