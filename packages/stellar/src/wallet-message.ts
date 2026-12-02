import { createHash } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

/**
 * Whether `signature` is the signature of the Stellar account `address` on `message`, made by a
 * wallet that was asked to sign a message (Freighter's `signMessage`, for instance).
 *
 * SEP-53 signs `SHA-256("Stellar Signed Message:\n" + message)`. Wallets from before it signed
 * `SHA-256(message)`, and that is taken as well: either way it is that key, on that message, which
 * is what a sign-in needs to know. Nothing else is: no transaction, no raw bytes of our choosing.
 */
export function verifySignedMessage(
  address: string,
  message: string,
  signature: Uint8Array,
): boolean {
  if (!StrKey.isValidEd25519PublicKey(address) || signature.length !== 64) return false;
  const key = Keypair.fromPublicKey(address);
  const bytes = Buffer.from(signature);
  if (key.verifyMessage(message, bytes)) return true;
  return key.verify(createHash('sha256').update(message, 'utf8').digest(), bytes);
}

/**
 * The 64 bytes of a signature as wallets hand it over: base64 (newer versions) or hex. Anything
 * else, including base64 that does not decode to exactly 64 bytes, is null.
 */
export function signatureBytes(text: string): Uint8Array | null {
  if (/^[0-9a-f]{128}$/i.test(text)) return Buffer.from(text, 'hex');
  if (!/^[A-Za-z0-9+/_-]{85,88}={0,2}$/.test(text)) return null;
  const bytes = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return bytes.length === 64 ? bytes : null;
}
