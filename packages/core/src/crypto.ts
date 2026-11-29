import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const VERSION = 1;

/**
 * Encrypts secrets that must be recoverable (webhook secrets). AES-256-GCM, bound to
 * a context string so a sealed value cannot be moved to another row.
 */
export class SecretBox {
  readonly #key: Buffer;

  /** @param key 32 bytes, as base64 or hex */
  constructor(key: string) {
    const decoded = /^[0-9a-f]{64}$/i.test(key)
      ? Buffer.from(key, 'hex')
      : Buffer.from(key, 'base64');
    if (decoded.length !== 32) throw new Error('encryption key must be 32 bytes (base64 or hex)');
    this.#key = decoded;
  }

  seal(plaintext: Uint8Array, context: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), nonce, cipher.getAuthTag(), body]);
  }

  open(sealed: Uint8Array, context: string): Buffer {
    const data = Buffer.from(sealed);
    if (data[0] !== VERSION || data.length < 29) throw new Error('not a sealed secret');
    const decipher = createDecipheriv('aes-256-gcm', this.#key, data.subarray(1, 13));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(data.subarray(13, 29));
    return Buffer.concat([decipher.update(data.subarray(29)), decipher.final()]);
  }
}

export function sha256(data: string | Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}
