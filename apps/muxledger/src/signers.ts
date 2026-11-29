import type { Tenant } from '@muxledger/core';
import {
  AwsKmsSigner,
  type Ed25519Signer,
  LocalSigner,
  VaultTransitSigner,
  VerifiedSigner,
} from '@muxledger/stellar';
import { Networks } from '@stellar/stellar-sdk';
import { ConfigError, type Env, read, required } from './config.js';

/**
 * Resolves where an operator key lives. The database holds the reference, never the key:
 *
 * - `aws-kms:<key id or ARN>`
 * - `vault:<mount>/<key>` (Vault or OpenBao transit; `VAULT_ADDR`, `VAULT_TOKEN`)
 * - `local:<ENV_VAR>` an `S...` seed in an environment variable, for development
 */
export async function resolveSigner(
  ref: string,
  networkPassphrase: string,
  env: Env = process.env,
): Promise<Ed25519Signer> {
  const separator = ref.indexOf(':');
  const kind = ref.slice(0, separator);
  const rest = ref.slice(separator + 1);
  switch (kind) {
    case 'aws-kms':
      return new VerifiedSigner(await AwsKmsSigner.create(rest));
    case 'vault': {
      const slash = rest.lastIndexOf('/');
      if (slash < 1) throw new ConfigError('vault key reference must be vault:<mount>/<key>');
      const namespace = read(env, 'VAULT_NAMESPACE');
      return new VerifiedSigner(
        new VaultTransitSigner({
          address: required(env, 'VAULT_ADDR'),
          // Read again for every call, so a rotated token file is picked up.
          token: async () => required(env, 'VAULT_TOKEN'),
          mount: rest.slice(0, slash),
          key: rest.slice(slash + 1),
          ...(namespace && { namespace }),
        }),
      );
    }
    case 'local':
      if (
        networkPassphrase === Networks.PUBLIC &&
        read(env, 'ALLOW_LOCAL_OPERATOR_KEY') !== 'true'
      ) {
        throw new ConfigError(
          'refusing to use an operator key from the environment on Mainnet; use a KMS or Vault',
        );
      }
      return new VerifiedSigner(new LocalSigner(required(env, rest)));
    default:
      throw new ConfigError(`unknown operator key reference: ${ref}`);
  }
}

/** Caches one signer per tenant. */
export function signerPool(
  networkPassphrase: string,
  env: Env = process.env,
): (tenant: Tenant) => Promise<Ed25519Signer> {
  const signers = new Map<string, Promise<Ed25519Signer>>();
  return (tenant) => {
    const ref = tenant.operatorKeyRef;
    if (!ref) throw new ConfigError(`tenant ${tenant.name} has no operator key`);
    let signer = signers.get(ref);
    if (!signer) {
      signer = resolveSigner(ref, networkPassphrase, env);
      signers.set(ref, signer);
      signer.catch(() => signers.delete(ref));
    }
    return signer;
  };
}
