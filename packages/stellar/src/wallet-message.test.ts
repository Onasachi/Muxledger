import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { signatureBytes, verifySignedMessage } from './wallet-message.js';

const MESSAGE =
  'MuxLedger dashboard sign-in\nAddress: G...\nNonce: abc\nExpires: 2026-12-02T12:00:00Z';

describe('verifySignedMessage', () => {
  const wallet = Keypair.random();

  it('takes a SEP-53 signature', () => {
    const signature = wallet.signMessage(MESSAGE);
    expect(verifySignedMessage(wallet.publicKey(), MESSAGE, signature)).toBe(true);
  });

  it('matches the SEP-53 hash: "Stellar Signed Message:\\n" and the message', () => {
    const hash = createHash('sha256')
      .update(Buffer.concat([Buffer.from('Stellar Signed Message:\n'), Buffer.from(MESSAGE)]))
      .digest();
    expect(verifySignedMessage(wallet.publicKey(), MESSAGE, wallet.sign(hash))).toBe(true);
  });

  it('takes a signature of the hash of the message, as older wallets made it', () => {
    const hash = createHash('sha256').update(MESSAGE).digest();
    expect(verifySignedMessage(wallet.publicKey(), MESSAGE, wallet.sign(hash))).toBe(true);
  });

  it('refuses another message, another key, the raw message, and garbage', () => {
    const signature = wallet.signMessage(MESSAGE);
    expect(verifySignedMessage(wallet.publicKey(), `${MESSAGE}.`, signature)).toBe(false);
    expect(verifySignedMessage(Keypair.random().publicKey(), MESSAGE, signature)).toBe(false);
    expect(
      verifySignedMessage(wallet.publicKey(), MESSAGE, wallet.sign(Buffer.from(MESSAGE))),
    ).toBe(false);
    expect(verifySignedMessage(wallet.publicKey(), MESSAGE, new Uint8Array(64))).toBe(false);
    expect(verifySignedMessage(wallet.publicKey(), MESSAGE, signature.subarray(0, 63))).toBe(false);
    expect(verifySignedMessage('GNOTANADDRESS', MESSAGE, signature)).toBe(false);
    expect(verifySignedMessage(Keypair.random().secret(), MESSAGE, signature)).toBe(false);
  });
});

describe('signatureBytes', () => {
  const signature = Keypair.random().signMessage('x');

  it('reads base64, base64url and hex', () => {
    expect(signatureBytes(Buffer.from(signature).toString('base64'))).toEqual(
      Buffer.from(signature),
    );
    expect(signatureBytes(Buffer.from(signature).toString('base64url'))).toEqual(
      Buffer.from(signature),
    );
    expect(signatureBytes(Buffer.from(signature).toString('hex'))).toEqual(Buffer.from(signature));
  });

  it('refuses anything that is not 64 bytes', () => {
    expect(signatureBytes('')).toBeNull();
    expect(signatureBytes(Buffer.alloc(63).toString('base64'))).toBeNull();
    expect(signatureBytes(Buffer.alloc(65).toString('base64'))).toBeNull();
    expect(
      signatureBytes('not a signature at all, but long enough to be checked by the pattern!!'),
    ).toBeNull();
    expect(signatureBytes('a'.repeat(127))).toBeNull();
  });
});
