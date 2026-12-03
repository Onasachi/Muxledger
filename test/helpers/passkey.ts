import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { passkeyKeyData, passkeyPublicKey } from '@muxledger/stellar';

/** The domain of the signing page, as tests have it. */
export const SIGNING_DOMAIN = 'sign.muxledger.example';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

/** User present and verified; with `ATTESTED`, the passkey that was made follows. */
const PRESENT_VERIFIED = 0x05;
const ATTESTED = 0x40;

/**
 * A passkey, as a phone or a laptop holds one: a P-256 key that signs WebAuthn assertions after
 * the user has shown their face or finger, and answers as a browser does.
 */
export class TestPasskey {
  readonly #privateKey: KeyObject;
  readonly #spki: Buffer;
  readonly publicKey: Uint8Array;
  readonly credentialId = randomBytes(16);

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.#privateKey = privateKey;
    this.#spki = publicKey.export({ type: 'spki', format: 'der' });
    this.publicKey = passkeyPublicKey(this.#spki);
  }

  /** As the account's signer knows it: bound to the signing page's domain. */
  keyData(domain = SIGNING_DOMAIN): Uint8Array {
    return passkeyKeyData({ publicKey: this.publicKey, domain, credentialId: this.credentialId });
  }

  /** What `navigator.credentials.create` returns for `challenge`, on a page of `domain`. */
  register(challenge: Uint8Array, domain = SIGNING_DOMAIN, origin = `https://${domain}`) {
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: Buffer.from(challenge).toString('base64url'),
        origin,
        crossOrigin: false,
      }),
    );
    // COSE: EC2, ES256, P-256, x, y.
    const cose = Buffer.concat([
      Buffer.from('a50102032620012158', 'hex'),
      Buffer.from([0x20]),
      this.publicKey.subarray(1, 33),
      Buffer.from('225820', 'hex'),
      this.publicKey.subarray(33, 65),
    ]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.credentialId.length);
    const authenticatorData = Buffer.concat([
      sha256(domain),
      Buffer.from([PRESENT_VERIFIED | ATTESTED, 0, 0, 0, 0]),
      Buffer.alloc(16), // AAGUID
      length,
      this.credentialId,
      cose,
    ]);
    return {
      credentialId: this.credentialId,
      clientDataJSON,
      authenticatorData,
      publicKey: this.#spki,
    };
  }

  /** What `navigator.credentials.get` returns for `challenge`, on a page of `domain`. */
  assert(challenge: Uint8Array, domain = SIGNING_DOMAIN, origin = `https://${domain}`) {
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: Buffer.from(challenge).toString('base64url'),
        origin,
        crossOrigin: false,
      }),
    );
    // The hash of the domain, user present and verified, a counter.
    const authenticatorData = Buffer.concat([
      sha256(domain),
      Buffer.from([PRESENT_VERIFIED, 0, 0, 0, 1]),
    ]);
    const signature = sign(
      'sha256',
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      this.#privateKey,
    );
    return { credentialId: this.credentialId, authenticatorData, clientDataJSON, signature };
  }
}
