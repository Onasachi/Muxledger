import type { Ed25519Signer } from './types.js';

export interface VaultTransitSignerOptions {
  /** e.g. `https://vault.internal:8200` */
  address: string;
  token: string | (() => Promise<string>);
  /** Name of an `ed25519` transit key. */
  key: string;
  mount?: string;
  namespace?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** HashiCorp Vault (or OpenBao) transit engine. The key never leaves Vault. */
export class VaultTransitSigner implements Ed25519Signer {
  readonly #options: VaultTransitSignerOptions;
  readonly #mount: string;

  constructor(options: VaultTransitSignerOptions) {
    this.#options = options;
    this.#mount = options.mount ?? 'transit';
  }

  async publicKey(): Promise<Uint8Array> {
    const body = await this.#request<{
      data: { type: string; latest_version: number; keys: Record<string, { public_key: string }> };
    }>('GET', `keys/${this.#key()}`);
    if (body.data.type !== 'ed25519') {
      throw new Error(`vault key is ${body.data.type}, expected ed25519`);
    }
    const version = body.data.keys[String(body.data.latest_version)];
    if (!version) throw new Error('vault key has no latest version');
    return new Uint8Array(Buffer.from(version.public_key, 'base64'));
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    const body = await this.#request<{ data: { signature: string } }>(
      'POST',
      `sign/${this.#key()}`,
      { input: Buffer.from(message).toString('base64') },
    );
    // vault:v<version>:<base64>
    const encoded = body.data.signature.split(':')[2];
    if (!encoded) throw new Error('unexpected vault signature format');
    return new Uint8Array(Buffer.from(encoded, 'base64'));
  }

  #key(): string {
    return encodeURIComponent(this.#options.key);
  }

  async #request<T>(method: string, path: string, json?: unknown): Promise<T> {
    const { token, namespace, timeoutMs = 10_000 } = this.#options;
    const response = await (this.#options.fetch ?? fetch)(
      `${this.#options.address.replace(/\/+$/, '')}/v1/${this.#mount}/${path}`,
      {
        method,
        headers: {
          'x-vault-token': typeof token === 'string' ? token : await token(),
          ...(namespace && { 'x-vault-namespace': namespace }),
          ...(json !== undefined && { 'content-type': 'application/json' }),
        },
        ...(json !== undefined && { body: JSON.stringify(json) }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!response.ok) throw new Error(`vault ${method} ${path}: HTTP ${response.status}`);
    return (await response.json()) as T;
  }
}
