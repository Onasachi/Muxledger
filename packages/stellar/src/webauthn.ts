import { createHash, createPublicKey, verify } from 'node:crypto';
import { passkeyPublicKey } from './self-custody.js';

/**
 * What the signing service checks of a passkey's answers, before anything is deployed or sent.
 *
 * The account checks the signatures that matter itself (contracts/webauthn-verifier): that they
 * are of the challenge, for the signing page's domain, with the customer present and verified.
 * These checks are the same and more (the page's origin), so that nothing is submitted that the
 * account would refuse, and nothing is set up that could never sign.
 */

/** Flags of authenticator data. */
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const BACKUP_ELIGIBLE = 0x08;
const BACKED_UP = 0x10;
const ATTESTED = 0x40;

/** The DER header of a P-256 SubjectPublicKeyInfo, the point follows. */
const P256_SPKI_HEADER = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

export class PasskeyError extends Error {
  override readonly name = 'PasskeyError';
}

export interface PasskeyPage {
  /** The relying party: the domain of the signing page. */
  domain: string;
  /** Where the signing page is served from, e.g. `https://sign.example.com`. */
  origins: readonly string[];
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

interface ClientData {
  type?: unknown;
  challenge?: unknown;
  origin?: unknown;
  crossOrigin?: unknown;
}

function clientData(json: Uint8Array, type: string, challenge: Uint8Array, page: PasskeyPage) {
  let data: ClientData;
  try {
    data = JSON.parse(Buffer.from(json).toString('utf8')) as ClientData;
  } catch {
    throw new PasskeyError('the browser said something that is not JSON');
  }
  if (data.type !== type) throw new PasskeyError(`not a ${type}`);
  if (data.challenge !== Buffer.from(challenge).toString('base64url')) {
    throw new PasskeyError('signed for something else: ask again');
  }
  if (typeof data.origin !== 'string' || !page.origins.includes(data.origin)) {
    throw new PasskeyError('not made on the signing page');
  }
  if (data.crossOrigin === true) throw new PasskeyError('made in a frame of another site');
}

function authenticatorData(bytes: Uint8Array, page: PasskeyPage): Buffer {
  const data = Buffer.from(bytes);
  if (data.length < 37) throw new PasskeyError('authenticator data is too short');
  if (!data.subarray(0, 32).equals(sha256(page.domain))) {
    throw new PasskeyError(`not a passkey of ${page.domain}`);
  }
  const flags = data[32]!;
  if (!(flags & USER_PRESENT) || !(flags & USER_VERIFIED)) {
    throw new PasskeyError('the customer was not verified (face, fingerprint or PIN)');
  }
  if (flags & BACKED_UP && !(flags & BACKUP_ELIGIBLE)) {
    throw new PasskeyError('authenticator data contradicts itself');
  }
  return data;
}

/**
 * A passkey that the customer just made: for the signing page, on it, for this challenge, with the
 * customer verified. Returns its public key, as the account knows it (65 bytes, uncompressed).
 */
export function checkRegistration(params: {
  page: PasskeyPage;
  challenge: Uint8Array;
  credentialId: Uint8Array;
  clientDataJSON: Uint8Array;
  authenticatorData: Uint8Array;
  /** As `getPublicKey()` gives it: a SubjectPublicKeyInfo. */
  publicKey: Uint8Array;
}): Uint8Array {
  clientData(params.clientDataJSON, 'webauthn.create', params.challenge, params.page);
  const data = authenticatorData(params.authenticatorData, params.page);
  if (!(data[32]! & ATTESTED) || data.length < 55) {
    throw new PasskeyError('the authenticator did not say which passkey it made');
  }
  // After the counter: the authenticator's AAGUID (16 bytes), the length of the credential ID, and
  // the ID itself.
  const length = data.readUInt16BE(53);
  if (!data.subarray(55, 55 + length).equals(Buffer.from(params.credentialId))) {
    throw new PasskeyError('the authenticator made another passkey than the one handed over');
  }
  try {
    return passkeyPublicKey(params.publicKey);
  } catch {
    throw new PasskeyError('this passkey does not use P-256: make one with another device');
  }
}

/**
 * A passkey's signature of a challenge: for the signing page, on it, with the customer verified,
 * and by the passkey whose public key this is.
 */
export function checkAssertion(params: {
  page: PasskeyPage;
  challenge: Uint8Array;
  /** 65 bytes, uncompressed. */
  publicKey: Uint8Array;
  clientDataJSON: Uint8Array;
  authenticatorData: Uint8Array;
  /** DER, as browsers give it, or r and s. */
  signature: Uint8Array;
}): void {
  clientData(params.clientDataJSON, 'webauthn.get', params.challenge, params.page);
  const data = authenticatorData(params.authenticatorData, params.page);
  const key = createPublicKey({
    key: Buffer.concat([P256_SPKI_HEADER, Buffer.from(params.publicKey)]),
    format: 'der',
    type: 'spki',
  });
  const signed = Buffer.concat([data, sha256(params.clientDataJSON)]);
  const signature = Buffer.from(params.signature);
  const valid = (() => {
    try {
      return verify(
        'sha256',
        signed,
        { key, dsaEncoding: signature.length === 64 ? 'ieee-p1363' : 'der' },
        signature,
      );
    } catch {
      return false;
    }
  })();
  if (!valid) throw new PasskeyError('the signature is not of this passkey');
}
