import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { passkeyPublicKey } from './self-custody.js';
import { checkAssertion, checkRegistration, type PasskeyPage } from './webauthn.js';

const DOMAIN = 'sign.example.com';
const page: PasskeyPage = { domain: DOMAIN, origins: [`https://${DOMAIN}`] };
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

/** A browser with a passkey, which can be told to get things wrong. */
function browser() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const credentialId = randomBytes(16);
  const client = (type: string, challenge: Uint8Array, over: Record<string, unknown> = {}) =>
    Buffer.from(
      JSON.stringify({
        type,
        challenge: Buffer.from(challenge).toString('base64url'),
        origin: `https://${DOMAIN}`,
        crossOrigin: false,
        ...over,
      }),
    );
  const authData = (flags: number, domain = DOMAIN, rest: Buffer = Buffer.alloc(0)) =>
    Buffer.concat([sha256(domain), Buffer.from([flags, 0, 0, 0, 7]), rest]);
  const attested = (id = credentialId) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(id.length);
    return Buffer.concat([Buffer.alloc(16), length, id, Buffer.from('a5', 'hex')]);
  };
  return {
    spki,
    publicKey: passkeyPublicKey(spki),
    credentialId,
    register(
      challenge: Uint8Array,
      o: { client?: Record<string, unknown>; flags?: number; domain?: string } = {},
    ) {
      return {
        page,
        challenge,
        credentialId,
        clientDataJSON: client('webauthn.create', challenge, o.client),
        authenticatorData: authData(o.flags ?? 0x45, o.domain, attested()),
        publicKey: spki,
      };
    },
    assert(
      challenge: Uint8Array,
      o: { client?: Record<string, unknown>; flags?: number; domain?: string } = {},
    ) {
      const clientDataJSON = client('webauthn.get', challenge, o.client);
      const authenticatorData = authData(o.flags ?? 0x05, o.domain);
      return {
        page,
        challenge,
        publicKey: passkeyPublicKey(spki),
        clientDataJSON,
        authenticatorData,
        signature: sign(
          'sha256',
          Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
          privateKey,
        ),
      };
    },
  };
}

describe('a passkey that the customer makes', () => {
  it('is taken when it was made for the signing page, on it, for the challenge', () => {
    const b = browser();
    const challenge = randomBytes(32);
    expect(checkRegistration(b.register(challenge))).toEqual(b.publicKey);
    // Synced passkeys say so; that is fine.
    expect(checkRegistration(b.register(challenge, { flags: 0x5d }))).toEqual(b.publicKey);
  });

  it('is refused otherwise', () => {
    const b = browser();
    const challenge = randomBytes(32);
    const refused: [string, ReturnType<typeof b.register>][] = [
      ['another challenge', { ...b.register(randomBytes(32)), challenge }],
      [
        'a sign-in',
        { ...b.register(challenge), clientDataJSON: b.assert(challenge).clientDataJSON },
      ],
      ['another page', b.register(challenge, { client: { origin: 'https://evil.example' } })],
      ['a frame', b.register(challenge, { client: { crossOrigin: true } })],
      ['another domain', b.register(challenge, { domain: 'evil.example' })],
      ['nobody verified', b.register(challenge, { flags: 0x41 })],
      ['nobody there', b.register(challenge, { flags: 0x44 })],
      ['no passkey said', b.register(challenge, { flags: 0x05 })],
      ['another passkey', { ...b.register(challenge), credentialId: randomBytes(16) }],
      [
        'not P-256',
        {
          ...b.register(challenge),
          publicKey: generateKeyPairSync('ed25519').publicKey.export({
            type: 'spki',
            format: 'der',
          }),
        },
      ],
      ['not JSON', { ...b.register(challenge), clientDataJSON: Buffer.from('{') }],
    ];
    for (const [what, given] of refused) {
      expect(() => checkRegistration(given), what).toThrow();
    }
  });
});

describe("a passkey's signature", () => {
  it('is taken when it signs the challenge on the signing page, verified', () => {
    const b = browser();
    const challenge = randomBytes(32);
    expect(() => checkAssertion(b.assert(challenge))).not.toThrow();
  });

  it('is refused otherwise', () => {
    const b = browser();
    const other = browser();
    const challenge = randomBytes(32);
    const refused: [string, ReturnType<typeof b.assert>][] = [
      ['another challenge', { ...b.assert(randomBytes(32)), challenge }],
      ['another page', b.assert(challenge, { client: { origin: `https://x.${DOMAIN}` } })],
      ['plain http', b.assert(challenge, { client: { origin: `http://${DOMAIN}` } })],
      ['a frame', b.assert(challenge, { client: { crossOrigin: true } })],
      ['a registration', b.assert(challenge, { client: { type: 'webauthn.create' } })],
      ['another domain', b.assert(challenge, { domain: 'evil.example' })],
      ['nobody verified', b.assert(challenge, { flags: 0x01 })],
      ['backed up, but not eligible', b.assert(challenge, { flags: 0x15 })],
      ['another passkey', { ...b.assert(challenge), publicKey: other.publicKey }],
      [
        'another signature',
        { ...b.assert(challenge), signature: other.assert(challenge).signature },
      ],
      ['garbage', { ...b.assert(challenge), signature: randomBytes(70) }],
      [
        'other data',
        {
          ...b.assert(challenge),
          authenticatorData: b.assert(challenge, { flags: 0x1d }).authenticatorData,
        },
      ],
    ];
    for (const [what, given] of refused) {
      expect(() => checkAssertion(given), what).toThrow();
    }
  });
});
