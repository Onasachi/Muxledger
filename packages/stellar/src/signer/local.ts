import { Keypair } from '@stellar/stellar-sdk';
import type { Ed25519Signer } from './types.js';

/**
 * Signs with a secret held in memory. For development, tests and offline admin
 * tooling only: a production operator key belongs in a KMS or HSM.
 */
export class LocalSigner implements Ed25519Signer {
  readonly #keypair: Keypair;

  /** @param secret an `S...` seed */
  constructor(secret: string) {
    this.#keypair = Keypair.fromSecret(secret);
  }

  async publicKey(): Promise<Uint8Array> {
    return this.#keypair.rawPublicKey();
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    return this.#keypair.sign(message);
  }
}
