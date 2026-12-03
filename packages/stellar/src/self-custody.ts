import { Address, hash, xdr } from '@stellar/stellar-sdk';
import {
  type ContractArtifacts,
  type DeployContext,
  deployContract,
  type SharedContracts,
  uploadWasm,
} from './deploy.js';
import { type ExternalSigner, externalSignerScVal, readContextRules } from './smart-account.js';

/**
 * Accounts that only their owners control.
 *
 * Every end user has an account of their own: the same smart account contract as a pooled
 * account, but its only rule is its owner's, any one of whose passkeys signs, and there is no
 * operator, no payout rule and no guardian. Whoever deploys it, or pays its fees, has no say over
 * it. A passkey signer names the domain of the page that may ask it to sign, and the verifier
 * refuses signatures made anywhere else (contracts/webauthn-verifier).
 */

/** P-256: the order of the curve, and half of it. */
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_ORDER = ORDER >> 1n;

/** The DER header of a P-256 public key's SubjectPublicKeyInfo; the point follows. */
const P256_SPKI_HEADER = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

/**
 * The key data of a passkey signer: its public key (65 bytes, uncompressed), the SHA-256 of the
 * domain that it belongs to, and its credential ID, for the signing page to find it again.
 */
export function passkeyKeyData(params: {
  publicKey: Uint8Array;
  domain: string;
  credentialId?: Uint8Array;
}): Uint8Array {
  if (params.publicKey.length !== 65 || params.publicKey[0] !== 0x04) {
    throw new Error('a passkey public key is 65 bytes, uncompressed');
  }
  if (!/^[a-z0-9.-]+$/.test(params.domain)) throw new Error('not a domain');
  return Buffer.concat([
    params.publicKey,
    hash(Buffer.from(params.domain, 'utf8')),
    params.credentialId ?? new Uint8Array(),
  ]);
}

/** The public key in a passkey's SubjectPublicKeyInfo, as `getPublicKey()` returns it. */
export function passkeyPublicKey(spki: Uint8Array): Uint8Array {
  const data = Buffer.from(spki);
  if (data.length !== 91 || !data.subarray(0, 26).equals(P256_SPKI_HEADER)) {
    throw new Error('not a P-256 public key: passkeys of this kind are not supported');
  }
  return data.subarray(26);
}

/**
 * An ECDSA P-256 signature as the network takes it: r and s, 32 bytes each, with s in the lower
 * half of the curve's order. Browsers give DER, and either half; both of these are taken.
 */
export function rawLowS(signature: Uint8Array): Uint8Array {
  const raw = signature.length === 64 ? Buffer.from(signature) : derToRaw(signature);
  const s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  if (s === 0n || s >= ORDER) throw new Error('not a P-256 signature');
  if (s <= HALF_ORDER) return raw;
  return Buffer.concat([
    raw.subarray(0, 32),
    Buffer.from((ORDER - s).toString(16).padStart(64, '0'), 'hex'),
  ]);
}

function derToRaw(der: Uint8Array): Buffer {
  const data = Buffer.from(der);
  const fail = () => new Error('not a DER-encoded ECDSA signature');
  if (data[0] !== 0x30 || data[1] !== data.length - 2) throw fail();
  let at = 2;
  const integer = () => {
    if (data[at] !== 0x02) throw fail();
    const length = data[at + 1]!;
    const value = data.subarray(at + 2, at + 2 + length);
    at += 2 + length;
    // (A leading zero keeps it positive; a number of more than 32 bytes is no part of P-256.)
    const trimmed = value[0] === 0 ? value.subarray(1) : value;
    if (trimmed.length > 32 || value.length !== length) throw fail();
    return Buffer.concat([Buffer.alloc(32 - trimmed.length), trimmed]);
  };
  const r = integer();
  const s = integer();
  if (at !== data.length) throw fail();
  return Buffer.concat([r, s]);
}

/** A `#[contracttype]` struct: a map with symbol keys in lexicographic order. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key]! })),
  );
}

/**
 * What a passkey signer hands the account: the browser's answer to an assertion whose challenge
 * was the digest of the authorization, as the XDR of `WebAuthnSigData`.
 */
export function webAuthnSignature(params: {
  /** DER, as browsers give it, or raw r and s. */
  signature: Uint8Array;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
}): Uint8Array {
  return struct({
    authenticator_data: xdr.ScVal.scvBytes(Buffer.from(params.authenticatorData)),
    client_data: xdr.ScVal.scvBytes(Buffer.from(params.clientDataJSON)),
    signature: xdr.ScVal.scvBytes(rawLowS(params.signature)),
  }).toXdr();
}

/** A passkey as a signer of an owner's account. */
export function passkeySigner(shared: SharedContracts, keyData: Uint8Array): ExternalSigner {
  return { verifier: shared.webAuthnVerifier, publicKey: keyData };
}

/**
 * Deploys an account that only its owner controls: `signers` are the owner's (passkeys), any one
 * of which signs, and nobody else's. Deploying it, and paying for it, gives no say over it.
 */
export async function deployOwnedAccount(
  ctx: DeployContext,
  wasm: ContractArtifacts,
  shared: SharedContracts,
  config: { signers: ExternalSigner[]; salt: Uint8Array },
): Promise<{ account: string; created: boolean }> {
  if (config.signers.length === 0) throw new Error('an account needs its owner');
  const deployed = await deployContract(ctx, {
    wasmHash: await uploadWasm(ctx, wasm.pooledAccount),
    salt: config.salt,
    constructorArgs: [
      xdr.ScVal.scvVec(config.signers.map(externalSignerScVal)),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: new Address(shared.thresholdPolicy).toScVal(),
          val: struct({ threshold: xdr.ScVal.scvU32(1) }),
        }),
      ]),
      // No operator, no payout rule, no guardian.
      xdr.ScVal.scvVec([]),
      xdr.ScVal.scvMap([]),
      xdr.ScVal.scvVec([]),
    ],
  });
  // What the chain says, rather than what was asked: one rule, of exactly these signers.
  const rules = await readContextRules(ctx.rpc, ctx.networkPassphrase, deployed.address);
  const expected = new Set(config.signers.map((s) => Buffer.from(s.publicKey).toString('hex')));
  const owner = rules[0];
  const found = new Set(
    (owner?.signers ?? []).map((s) =>
      s.kind === 'external' ? Buffer.from(s.publicKey).toString('hex') : s.address,
    ),
  );
  if (
    rules.length !== 1 ||
    owner?.contract !== null ||
    found.size !== expected.size ||
    [...expected].some((key) => !found.has(key))
  ) {
    throw new Error(`${deployed.address} is not an account of these signers alone`);
  }
  return { account: deployed.address, created: deployed.created };
}
