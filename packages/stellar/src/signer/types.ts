/**
 * An ed25519 key that can sign but cannot be read.
 *
 * The operator key lives behind this interface so that production deployments keep
 * it in a KMS or HSM and it never touches disk, or this process, in plaintext.
 */
export interface Ed25519Signer {
  /** Raw 32-byte public key. */
  publicKey(): Promise<Uint8Array>;
  /** Pure ed25519 over exactly these bytes (no pre-hashing). Returns 64 bytes. */
  sign(message: Uint8Array): Promise<Uint8Array>;
}
