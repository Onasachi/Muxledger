import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { passkeyKeyData, passkeyPublicKey } from '@muxledger/stellar';

/** The domain of the signing page, as tests have it. */
export const SIGNING_DOMAIN = 'sign.muxledger.example';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

/**
 * A passkey, as a phone or a laptop holds one: a P-256 key that signs WebAuthn assertions after
 * the user has shown their face or finger, and answers as a browser does.
 */
export class TestPasskey {
  readonly #privateKey: KeyObject;
  readonly publicKey: Uint8Array;
  readonly credentialId = randomBytes(16);

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.#privateKey = privateKey;
    this.publicKey = passkeyPublicKey(publicKey.export({ type: 'spki', format: 'der' }));
  }

  /** As the account's signer knows it: bound to the signing page's domain. */
  keyData(domain = SIGNING_DOMAIN): Uint8Array {
    return passkeyKeyData({ publicKey: this.publicKey, domain, credentialId: this.credentialId });
  }

  /** What `navigator.credentials.get` returns for `challenge`, on a page of `domain`. */
  assert(challenge: Uint8Array, domain = SIGNING_DOMAIN) {
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: Buffer.from(challenge).toString('base64url'),
        origin: `https://${domain}`,
        crossOrigin: false,
      }),
    );
    // The hash of the domain, user present and verified, a counter.
    const authenticatorData = Buffer.concat([sha256(domain), Buffer.from([0x05, 0, 0, 0, 1])]);
    const signature = sign(
      'sha256',
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      this.#privateKey,
    );
    return { authenticatorData, clientDataJSON, signature };
  }
}
