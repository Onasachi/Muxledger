import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { AwsKmsSigner, type KmsLike } from './aws-kms.js';
import { LocalSigner } from './local.js';
import type { Ed25519Signer } from './types.js';
import { VaultTransitSigner } from './vault.js';
import { VerifiedSigner } from './verified.js';

const message = new Uint8Array(32).fill(7);
const spki = (key: KeyObject) => new Uint8Array(key.export({ type: 'spki', format: 'der' }));

async function verifies(signer: Ed25519Signer): Promise<boolean> {
  const { StrKey } = await import('@stellar/stellar-sdk');
  const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(await signer.publicKey()));
  return key.verify(message, await signer.sign(message));
}

/** Behaves like AWS KMS with an ECC_NIST_EDWARDS25519 key. */
function fakeKms(type: 'ed25519' | 'ec' = 'ed25519') {
  const { publicKey, privateKey } =
    type === 'ed25519'
      ? generateKeyPairSync('ed25519')
      : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const requests: object[] = [];
  const client: KmsLike = {
    async getPublicKey() {
      return { PublicKey: spki(publicKey), KeySpec: type };
    },
    async sign(input) {
      requests.push(input);
      return { Signature: new Uint8Array(sign(null, input.Message, privateKey)) };
    },
  };
  return { client, requests };
}

describe('LocalSigner', () => {
  it('signs', async () => {
    expect(await verifies(new LocalSigner(Keypair.random().secret()))).toBe(true);
  });
});

describe('AwsKmsSigner', () => {
  it('signs the raw message, not a hash of it', async () => {
    const { client, requests } = fakeKms();
    expect(await verifies(new AwsKmsSigner(client, 'alias/operator'))).toBe(true);
    expect(requests).toMatchObject([
      { KeyId: 'alias/operator', MessageType: 'RAW', SigningAlgorithm: 'ED25519_SHA_512' },
    ]);
  });

  it('refuses a key of another kind', async () => {
    await expect(new AwsKmsSigner(fakeKms('ec').client, 'k').publicKey()).rejects.toThrow(
      'not ed25519',
    );
  });

  it('refuses an empty answer', async () => {
    const client = { ...fakeKms().client, sign: async () => ({}) };
    await expect(new AwsKmsSigner(client, 'k').sign(message)).rejects.toThrow('no signature');
  });
});

describe('VaultTransitSigner', () => {
  const keypair = Keypair.random();
  const vault = (answer: (url: string, init: RequestInit) => Response) =>
    new VaultTransitSigner({
      address: 'https://vault.test/',
      token: async () => 't0ken',
      key: 'op/1',
      mount: 'transit',
      namespace: 'team',
      fetch: async (url, init) => answer(String(url), init!),
    });

  it('reads the latest key version and signs', async () => {
    const seen: string[] = [];
    const signer = vault((url, init) => {
      seen.push(`${init.method} ${url}`);
      expect(new Headers(init.headers).get('x-vault-token')).toBe('t0ken');
      expect(new Headers(init.headers).get('x-vault-namespace')).toBe('team');
      if (url.includes('/keys/')) {
        return Response.json({
          data: {
            type: 'ed25519',
            latest_version: 2,
            keys: {
              1: { public_key: 'AAAA' },
              2: { public_key: Buffer.from(keypair.rawPublicKey()).toString('base64') },
            },
          },
        });
      }
      const { input } = JSON.parse(String(init.body)) as { input: string };
      const signature = keypair.sign(new Uint8Array(Buffer.from(input, 'base64')));
      return Response.json({
        data: { signature: `vault:v2:${Buffer.from(signature).toString('base64')}` },
      });
    });
    expect(await verifies(signer)).toBe(true);
    expect(seen).toEqual([
      'GET https://vault.test/v1/transit/keys/op%2F1',
      'POST https://vault.test/v1/transit/sign/op%2F1',
    ]);
  });

  it('keeps signing with the version it began with, or was told to use', async () => {
    let latest = 2;
    const used: unknown[] = [];
    const answer = (url: string, init: RequestInit) => {
      if (url.includes('/keys/')) {
        const key = { public_key: Buffer.from(keypair.rawPublicKey()).toString('base64') };
        return Response.json({
          data: { type: 'ed25519', latest_version: latest, keys: { 1: key, 2: key, 3: key } },
        });
      }
      used.push(JSON.parse(String(init.body)).key_version);
      return Response.json({
        data: { signature: `vault:v1:${Buffer.alloc(64).toString('base64')}` },
      });
    };
    const signer = vault(answer);
    await signer.sign(message);
    latest = 3; // somebody rotates the key
    await signer.publicKey();
    await signer.sign(message);
    const pinned = new VaultTransitSigner({
      address: 'https://vault.test/',
      token: 't',
      key: 'op',
      version: 1,
      fetch: async (url, init) => answer(String(url), init!),
    });
    await pinned.sign(message);
    expect(used).toEqual([2, 2, 1]);
    const gone = new VaultTransitSigner({
      address: 'https://vault.test/',
      token: 't',
      key: 'op',
      version: 9,
      fetch: async (url, init) => answer(String(url), init!),
    });
    await expect(gone.publicKey()).rejects.toThrow('no version 9');
  });

  it('refuses other key types and reports HTTP errors', async () => {
    const aes = vault(() =>
      Response.json({ data: { type: 'aes256-gcm96', latest_version: 1, keys: {} } }),
    );
    await expect(aes.publicKey()).rejects.toThrow('expected ed25519');
    const sealed = vault(() => new Response('{}', { status: 503 }));
    await expect(sealed.sign(message)).rejects.toThrow('HTTP 503');
  });
});

describe('VerifiedSigner', () => {
  const good = new LocalSigner(Keypair.random().secret());

  it('passes good signatures through and asks for the key once', async () => {
    let asked = 0;
    const signer = new VerifiedSigner({
      publicKey: () => {
        asked += 1;
        return good.publicKey();
      },
      sign: (m) => good.sign(m),
    });
    expect(await verifies(signer)).toBe(true);
    expect(await verifies(signer)).toBe(true);
    expect(asked).toBe(1);
  });

  it.each<[string, Partial<Ed25519Signer>]>([
    ['another key', { sign: (m) => new LocalSigner(Keypair.random().secret()).sign(m) }],
    ['a signature of something else', { sign: () => good.sign(new Uint8Array(32)) }],
    ['a short signature', { sign: async () => new Uint8Array(63) }],
    ['a short key', { publicKey: async () => new Uint8Array(31) }],
  ])('refuses %s', async (_, override) => {
    const signer = new VerifiedSigner({
      publicKey: () => good.publicKey(),
      sign: (m) => good.sign(m),
      ...override,
    });
    await expect(signer.sign(message)).rejects.toThrow();
  });

  it('asks again after a failure', async () => {
    let calls = 0;
    const signer = new VerifiedSigner({
      publicKey: async () => {
        if (++calls === 1) throw new Error('unreachable');
        return good.publicKey();
      },
      sign: (m) => good.sign(m),
    });
    await expect(signer.sign(message)).rejects.toThrow('unreachable');
    expect(await verifies(signer)).toBe(true);
  });
});
