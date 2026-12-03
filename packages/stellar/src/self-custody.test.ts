import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { passkeyKeyData, passkeyPublicKey, rawLowS, webAuthnSignature } from './self-custody.js';

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

/** A P-256 key as a passkey holds it, and its public key as a browser hands it over (SPKI). */
function passkey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, publicKey, spki: publicKey.export({ type: 'spki', format: 'der' }) };
}

const flip = (raw: Buffer) => {
  const s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  return Buffer.concat([
    raw.subarray(0, 32),
    Buffer.from((ORDER - s).toString(16).padStart(64, '0'), 'hex'),
  ]);
};

describe('a passkey signer', () => {
  it('is its public key, the hash of its domain, and its credential ID', () => {
    const { spki } = passkey();
    const publicKey = passkeyPublicKey(spki);
    expect(publicKey).toHaveLength(65);
    expect(publicKey[0]).toBe(0x04);
    const keyData = Buffer.from(
      passkeyKeyData({ publicKey, domain: 'sign.example.com', credentialId: Buffer.from('id') }),
    );
    expect(keyData.subarray(0, 65)).toEqual(Buffer.from(publicKey));
    expect(keyData.subarray(65, 97)).toEqual(sha256('sign.example.com'));
    expect(keyData.subarray(97).toString()).toBe('id');
  });

  it('refuses what is not a P-256 key, or not a domain', () => {
    const ed25519 = generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'der',
    });
    expect(() => passkeyPublicKey(ed25519)).toThrow('P-256');
    const publicKey = passkeyPublicKey(passkey().spki);
    expect(() =>
      passkeyKeyData({ publicKey: publicKey.subarray(1), domain: 'a.example' }),
    ).toThrow();
    expect(() => passkeyKeyData({ publicKey, domain: 'https://a.example/' })).toThrow('domain');
  });
});

describe('a passkey signature', () => {
  const message = Buffer.from('authenticator data and the hash of the client data');

  it('comes from DER as r and s, still valid', () => {
    const { privateKey, publicKey } = passkey();
    for (let i = 0; i < 20; i++) {
      const raw = rawLowS(sign('sha256', message, privateKey));
      expect(raw).toHaveLength(64);
      expect(verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw)).toBe(
        true,
      );
    }
  });

  it('has its s in the lower half, as the network takes it', () => {
    const { privateKey, publicKey } = passkey();
    for (let i = 0; i < 20; i++) {
      const low = rawLowS(sign('sha256', message, privateKey));
      const high = flip(Buffer.from(low));
      // Both are valid ECDSA; only the low one is taken, so the high one is turned into it.
      expect(verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, high)).toBe(
        true,
      );
      expect(rawLowS(high)).toEqual(low);
      expect(BigInt(`0x${Buffer.from(low).subarray(32).toString('hex')}`) <= ORDER >> 1n).toBe(
        true,
      );
    }
  });

  it('refuses what is not one', () => {
    for (const bad of [
      Buffer.alloc(10),
      Buffer.from('3006020101020101ff', 'hex'),
      Buffer.from('30060201010201', 'hex'),
      Buffer.alloc(64),
    ]) {
      expect(() => rawLowS(bad), bad.toString('hex')).toThrow();
    }
  });

  it('goes to the account as the XDR of WebAuthnSigData', () => {
    const { privateKey } = passkey();
    const authenticatorData = Buffer.concat([
      sha256('sign.example.com'),
      Buffer.from([5, 0, 0, 0, 1]),
    ]);
    const clientDataJSON = Buffer.from('{"type":"webauthn.get","challenge":"abc"}');
    const der = sign(
      'sha256',
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      privateKey,
    );
    const fields = scValToNative(
      xdr.ScVal.fromXDR(
        Buffer.from(webAuthnSignature({ signature: der, authenticatorData, clientDataJSON })),
      ),
    ) as Record<string, Buffer>;
    expect(Object.keys(fields).sort()).toEqual(['authenticator_data', 'client_data', 'signature']);
    expect(Buffer.from(fields.authenticator_data!)).toEqual(authenticatorData);
    expect(Buffer.from(fields.client_data!)).toEqual(clientDataJSON);
    expect(Buffer.from(fields.signature!)).toEqual(Buffer.from(rawLowS(der)));
  });
});
