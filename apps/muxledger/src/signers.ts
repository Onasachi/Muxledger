import { isUuid, openOperatorKey, type Queryable, SecretBox, type Tenant } from '@muxledger/core';
import {
  AwsKmsSigner,
  type Ed25519Signer,
  LocalSigner,
  VaultTransitSigner,
  VerifiedSigner,
} from '@muxledger/stellar';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { ConfigError, type Env, read, required } from './config.js';

/**
 * Resolves where an operator key lives. The database holds the reference, never the key:
 *
 * - `aws-kms:<key id or ARN>`
 * - `vault:<mount>/<key>[@<version>]` (Vault or OpenBao transit; `VAULT_ADDR`, `VAULT_TOKEN`)
 * - `local:<ENV_VAR>` an `S...` seed in an environment variable, for development
 * - `sealed:<id>` a key that onboarding made for a business, kept in the database sealed with
 *   `OPERATOR_SEAL_KEY`. Not on Mainnet, unless `ALLOW_SEALED_OPERATOR_KEY=true`.
 */
export async function resolveSigner(
  ref: string,
  networkPassphrase: string,
  env: Env = process.env,
  /** Where `sealed:` keys are kept. */
  db?: Queryable,
): Promise<Ed25519Signer> {
  const separator = ref.indexOf(':');
  const kind = ref.slice(0, separator);
  const rest = ref.slice(separator + 1);
  switch (kind) {
    case 'aws-kms':
      return new VerifiedSigner(await AwsKmsSigner.create(rest));
    case 'vault': {
      const [path, version] = rest.split('@') as [string, string?];
      const slash = path.lastIndexOf('/');
      if (slash < 1 || (version !== undefined && !/^[1-9]\d*$/.test(version))) {
        throw new ConfigError('vault key reference must be vault:<mount>/<key>[@<version>]');
      }
      const namespace = read(env, 'VAULT_NAMESPACE');
      return new VerifiedSigner(
        new VaultTransitSigner({
          address: required(env, 'VAULT_ADDR'),
          // Read again for every call, so a rotated token file is picked up.
          token: async () => required(env, 'VAULT_TOKEN'),
          mount: path.slice(0, slash),
          key: path.slice(slash + 1),
          ...(version !== undefined && { version: Number(version) }),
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
    case 'sealed': {
      if (
        networkPassphrase === Networks.PUBLIC &&
        read(env, 'ALLOW_SEALED_OPERATOR_KEY') !== 'true'
      ) {
        throw new ConfigError(
          'refusing to use an operator key kept in the database on Mainnet; use a KMS or Vault',
        );
      }
      if (!isUuid(rest)) throw new ConfigError('a sealed key reference is sealed:<id>');
      if (!db)
        throw new ConfigError('a sealed key is kept in the database, which this cannot read');
      const box = new SecretBox(required(env, 'OPERATOR_SEAL_KEY'));
      const { publicKey, secret } = await openOperatorKey(db, box, rest);
      if (Keypair.fromSecret(secret).publicKey() !== publicKey) {
        throw new ConfigError(`the sealed key ${rest} is not the key it says it is`);
      }
      return new VerifiedSigner(new LocalSigner(secret));
    }
    default:
      throw new ConfigError(`unknown operator key reference: ${ref}`);
  }
}

/** Caches one signer per tenant. */
export function signerPool(
  networkPassphrase: string,
  env: Env = process.env,
  db?: Queryable,
): (tenant: Tenant) => Promise<Ed25519Signer> {
  const signers = new Map<string, Promise<Ed25519Signer>>();
  return (tenant) => {
    const ref = tenant.operatorKeyRef;
    if (!ref) throw new ConfigError(`tenant ${tenant.name} has no operator key`);
    let signer = signers.get(ref);
    if (!signer) {
      signer = resolveSigner(ref, networkPassphrase, env, db);
      signers.set(ref, signer);
      signer.catch(() => signers.delete(ref));
    }
    return signer;
  };
}
