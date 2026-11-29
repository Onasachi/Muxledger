import type { Ed25519Signer } from './types.js';

/** The part of `KMSClient` that is used, so the SDK stays an optional dependency. */
export interface KmsLike {
  getPublicKey(input: { KeyId: string }): Promise<{
    PublicKey?: Uint8Array;
    KeySpec?: string;
  }>;
  sign(input: {
    KeyId: string;
    Message: Uint8Array;
    MessageType: 'RAW';
    SigningAlgorithm: 'ED25519_SHA_512';
  }): Promise<{ Signature?: Uint8Array }>;
}

/** DER prefix of an ed25519 SubjectPublicKeyInfo (RFC 8410). */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** AWS KMS asymmetric key of spec `ECC_NIST_EDWARDS25519`. */
export class AwsKmsSigner implements Ed25519Signer {
  readonly #client: KmsLike;
  readonly #keyId: string;

  constructor(client: KmsLike, keyId: string) {
    this.#client = client;
    this.#keyId = keyId;
  }

  /** Uses `@aws-sdk/client-kms` with the default credential chain. */
  static async create(keyId: string, region?: string): Promise<AwsKmsSigner> {
    const { KMSClient, GetPublicKeyCommand, SignCommand } = await import('@aws-sdk/client-kms');
    const kms = new KMSClient(region ? { region } : {});
    // Without this the SDK waits for as long as the connection stays open.
    const limit = () => ({ abortSignal: AbortSignal.timeout(10_000) });
    return new AwsKmsSigner(
      {
        getPublicKey: (input) => kms.send(new GetPublicKeyCommand(input), limit()),
        sign: (input) => kms.send(new SignCommand(input), limit()),
      },
      keyId,
    );
  }

  async publicKey(): Promise<Uint8Array> {
    const { PublicKey, KeySpec } = await this.#client.getPublicKey({ KeyId: this.#keyId });
    const der = Buffer.from(PublicKey ?? []);
    if (der.length !== 44 || !der.subarray(0, 12).equals(SPKI_PREFIX)) {
      throw new Error(`KMS key is not ed25519 (spec ${KeySpec ?? 'unknown'})`);
    }
    return new Uint8Array(der.subarray(12));
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    const { Signature } = await this.#client.sign({
      KeyId: this.#keyId,
      Message: message,
      // Pure ed25519. `ED25519_PH_SHA_512` pre-hashes and would not verify on-chain.
      MessageType: 'RAW',
      SigningAlgorithm: 'ED25519_SHA_512',
    });
    if (!Signature) throw new Error('KMS returned no signature');
    return new Uint8Array(Signature);
  }
}
