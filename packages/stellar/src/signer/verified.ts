import { Keypair, StrKey } from '@stellar/stellar-sdk';
import type { Ed25519Signer } from './types.js';

/**
 * Wraps a remote signer and checks every signature it returns.
 *
 * A wrong key or the wrong signing mode (pre-hashed ed25519, a common KMS default)
 * then fails here with a clear error, instead of on-chain after a withdrawal was
 * already committed to.
 */
export class VerifiedSigner implements Ed25519Signer {
  readonly #inner: Ed25519Signer;
  #publicKey: Promise<Uint8Array> | undefined;

  constructor(inner: Ed25519Signer) {
    this.#inner = inner;
  }

  publicKey(): Promise<Uint8Array> {
    this.#publicKey ??= this.#inner.publicKey().catch((error) => {
      this.#publicKey = undefined;
      throw error;
    });
    return this.#publicKey;
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    const [publicKey, signature] = await Promise.all([this.publicKey(), this.#inner.sign(message)]);
    if (publicKey.length !== 32 || signature.length !== 64) {
      throw new Error('signer returned malformed ed25519 data');
    }
    const keypair = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(publicKey));
    if (!keypair.verify(message, signature)) {
      throw new Error('signer returned a signature that does not match its own public key');
    }
    return signature;
  }
}
