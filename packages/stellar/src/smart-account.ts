/**
 * Client side of the pooled account: authorization payloads and configuration
 * reads for OpenZeppelin `stellar-accounts` 0.8.
 */
import { createHmac, randomBytes } from 'node:crypto';
import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import type { RpcClient } from './rpc.js';
import type { Ed25519Signer } from './signer/types.js';
import { type ContractCall, hostFunction, SimulationError, simulateRead } from './simulate.js';

/** `Signer::External(verifier, public_key)`. */
export interface ExternalSigner {
  verifier: string;
  publicKey: Uint8Array;
}

/** Rule 0 is always the admin rule, see `contracts/pooled-account`. */
export const ADMIN_RULE_ID = 0;

// ---------------------------------------------------------------- encoding

const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(b);
const address = (a: string) => new Address(a).toScVal();

/** A `#[contracttype]` struct: a map with symbol keys in lexicographic order. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: symbol(key), val: fields[key]! })),
  );
}

export function externalSignerScVal({ verifier, publicKey }: ExternalSigner): xdr.ScVal {
  return xdr.ScVal.scvVec([symbol('External'), address(verifier), bytes(publicKey)]);
}

/**
 * The 32 bytes every external signer signs.
 *
 * Not the host's signature payload: the account also commits to its own address
 * and to the context rules, so a signature given under a weak rule cannot be
 * presented under a strong one.
 */
export function authDigest(preimage: {
  account: string;
  signaturePayload: Uint8Array;
  contextRuleIds: number[];
}): Uint8Array {
  return hash(
    struct({
      account: address(preimage.account),
      context_rule_ids: xdr.ScVal.scvVec(preimage.contextRuleIds.map(u32)),
      signature_payload: bytes(preimage.signaturePayload),
    }).toXdr(),
  );
}

/**
 * The nonce of a payout, derived from what identifies it, so that whoever signs for the
 * same payout again signs with the same nonce. The chain spends a nonce once.
 *
 * Keyed, because nonces are public and what identifies a payout may be easy to guess.
 */
export function payoutNonce(key: Uint8Array, account: string, payout: string, salt = 0): bigint {
  return createHmac('sha256', key)
    .update(['muxledger payout', account, payout, salt].join('\0'))
    .digest()
    .readBigInt64BE(0);
}

export interface NonceStatus {
  spent: boolean;
  /** As of the end of this ledger. */
  ledger: number;
  /**
   * The chain remembers a spent nonce for at least this many ledgers, and at least until
   * the signature that spent it has expired.
   */
  rememberedFor: number;
}

/** Whether an authorization of `account` with this nonce has been used, says the chain. */
export async function readNonce(
  rpc: RpcClient,
  account: string,
  nonce: bigint,
): Promise<NonceStatus> {
  const { entries, latestLedger } = await rpc.getLedgerEntries([
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(account).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
        durability: xdr.ContractDataDurability.temporary,
      }),
    ),
    xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingStateArchival,
      }),
    ),
  ]);
  let spent = false;
  let rememberedFor = 0;
  for (const { data } of entries) {
    if (data.type === 'contractData') spent = true;
    if (data.type === 'configSetting' && data.configSetting.type === 'configSettingStateArchival') {
      rememberedFor = data.configSetting.stateArchivalSettings.minTemporaryTtl;
    }
  }
  return { spent, ledger: latestLedger, rememberedFor };
}

export interface SignerSignature {
  signer: ExternalSigner;
  signature: Uint8Array;
}

/** The `AuthPayload` that goes into the credentials' signature field. */
export function authPayloadScVal(
  signatures: SignerSignature[],
  contextRuleIds: number[],
): xdr.ScVal {
  const entries = [...signatures]
    // The host rejects maps whose keys are out of order.
    .sort((a, b) => compareSigners(a.signer, b.signer))
    .map(
      ({ signer, signature }) =>
        new xdr.ScMapEntry({ key: externalSignerScVal(signer), val: bytes(signature) }),
    );
  return struct({
    context_rule_ids: xdr.ScVal.scvVec(contextRuleIds.map(u32)),
    signers: xdr.ScVal.scvMap(entries),
  });
}

function compareSigners(a: ExternalSigner, b: ExternalSigner): number {
  const rawA = Buffer.from(new Address(a.verifier).toBuffer());
  const rawB = Buffer.from(new Address(b.verifier).toBuffer());
  return (
    Buffer.compare(rawA, rawB) || Buffer.compare(Buffer.from(a.publicKey), Buffer.from(b.publicKey))
  );
}

// ---------------------------------------------------------------- authorization entries

/** A fresh nonce. Chosen by us, never by the RPC, because it is what identifies a payout. */
export function randomNonce(): bigint {
  return randomBytes(8).readBigInt64BE();
}

/** An unsigned, address-bound (CAP-71 V2) authorization for one contract call. */
export function unsignedAuthEntry(params: {
  account: string;
  call: ContractCall;
  nonce: bigint;
  expirationLedger: number;
}): xdr.SorobanAuthorizationEntry {
  const func = hostFunction(params.call);
  if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unreachable');
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(params.account).toScAddress(),
        nonce: params.nonce,
        signatureExpirationLedger: params.expirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        func.invokeContract,
      ),
      subInvocations: [],
    }),
  });
}

/** The digest an external signer must sign to authorize `entry` under a rule. */
export function authEntryDigest(
  entry: xdr.SorobanAuthorizationEntry,
  contextRuleIds: number[],
  networkPassphrase: string,
): Uint8Array {
  const credentials = v2Credentials(entry);
  const preimage = buildAuthorizationEntryPreimage(
    entry,
    credentials.signatureExpirationLedger,
    networkPassphrase,
  );
  return authDigest({
    account: Address.fromScAddress(credentials.address).toString(),
    signaturePayload: hash(preimage.toXdr()),
    contextRuleIds,
  });
}

/** Attaches signatures to an entry. */
export function attachSignatures(
  entry: xdr.SorobanAuthorizationEntry,
  signatures: SignerSignature[],
  contextRuleIds: number[],
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeEntry(
    entry,
    async () => ({ signatureScVal: authPayloadScVal(signatures, contextRuleIds) }),
    v2Credentials(entry).signatureExpirationLedger,
    networkPassphrase,
  );
}

/** Signs an entry with one key held by `signer`. */
export async function signAuthEntry(params: {
  entry: xdr.SorobanAuthorizationEntry;
  contextRuleId: number;
  verifier: string;
  signer: Ed25519Signer;
  networkPassphrase: string;
}): Promise<xdr.SorobanAuthorizationEntry> {
  const rules = [params.contextRuleId];
  const digest = authEntryDigest(params.entry, rules, params.networkPassphrase);
  const [publicKey, signature] = await Promise.all([
    params.signer.publicKey(),
    params.signer.sign(digest),
  ]);
  return attachSignatures(
    params.entry,
    [{ signer: { verifier: params.verifier, publicKey }, signature }],
    rules,
    params.networkPassphrase,
  );
}

export function v2Credentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials {
  if (entry.credentials.type !== 'sorobanCredentialsAddressV2') {
    throw new Error(`expected address-bound credentials, got ${entry.credentials.type}`);
  }
  return entry.credentials.addressV2;
}

// ---------------------------------------------------------------- configuration reads

export interface ContextRule {
  id: number;
  name: string;
  /** Token (or other contract) the rule is scoped to, or null for `Default`. */
  contract: string | null;
  validUntil: number | null;
  signers: (
    | { kind: 'external'; verifier: string; publicKey: Uint8Array; id: number }
    | { kind: 'delegated'; address: string; id: number }
  )[];
  policies: { address: string; id: number }[];
}

/** Reads every context rule of a pooled account. */
export async function readContextRules(
  rpc: RpcClient,
  networkPassphrase: string,
  account: string,
): Promise<ContextRule[]> {
  const read = (method: string, args: xdr.ScVal[]) =>
    simulateRead(rpc, networkPassphrase, { contract: account, method, args });

  const count = scValToNative((await read('get_context_rules_count', [])).value) as number;
  const rules: ContextRule[] = [];
  // IDs are never reused, so removed rules leave gaps; stop once all are found.
  for (let id = 0; rules.length < count && id < count + MAX_RETIRED_RULES; id++) {
    try {
      rules.push(parseContextRule((await read('get_context_rule', [u32(id)])).value));
    } catch (error) {
      if (!(error instanceof SimulationError) || error.contractError !== RULE_NOT_FOUND) {
        throw error;
      }
    }
  }
  if (rules.length < count) throw new Error(`only ${rules.length} of ${count} rules were found`);
  return rules;
}

const RULE_NOT_FOUND = 3000;
const MAX_RETIRED_RULES = 2_000;

/** Signatures that the admin rule needs, as its policy says. */
export async function readThreshold(
  rpc: RpcClient,
  networkPassphrase: string,
  params: { policy: string; account: string; ruleId: number },
): Promise<number | null> {
  try {
    const { value } = await simulateRead(rpc, networkPassphrase, {
      contract: params.policy,
      method: 'get_threshold',
      args: [u32(params.ruleId), address(params.account)],
    });
    return scValToNative(value) as number;
  } catch (error) {
    if (error instanceof SimulationError) return null;
    throw error;
  }
}

/** Who can freeze the account, and whether somebody did. */
export async function readGuardians(
  rpc: RpcClient,
  networkPassphrase: string,
  account: string,
): Promise<{ guardians: string[]; frozen: boolean }> {
  const read = async (method: string) =>
    scValToNative(
      (await simulateRead(rpc, networkPassphrase, { contract: account, method, args: [] })).value,
    ) as unknown;
  return {
    guardians: (await read('guardians')) as string[],
    frozen: (await read('frozen')) as boolean,
  };
}

function parseContextRule(value: xdr.ScVal): ContextRule {
  const raw = scValToNative(value) as {
    id: number;
    name: string;
    context_type: [string, ...unknown[]];
    valid_until: number | null | undefined;
    signers: [string, ...unknown[]][];
    signer_ids: number[];
    policies: string[];
    policy_ids: number[];
  };
  return {
    id: raw.id,
    name: raw.name,
    contract: raw.context_type[0] === 'CallContract' ? (raw.context_type[1] as string) : null,
    validUntil: raw.valid_until ?? null,
    signers: raw.signers.map((s, i) =>
      s[0] === 'External'
        ? {
            kind: 'external' as const,
            verifier: s[1] as string,
            publicKey: new Uint8Array(s[2] as Uint8Array),
            id: raw.signer_ids[i]!,
          }
        : { kind: 'delegated' as const, address: s[1] as string, id: raw.signer_ids[i]! },
    ),
    policies: raw.policies.map((p, i) => ({ address: p, id: raw.policy_ids[i]! })),
  };
}

// ---------------------------------------------------------------- payout policy

export interface PayoutLimits {
  maxPerTransfer: bigint;
  maxPerWindow: bigint;
  windowSeconds: bigint;
  allowedDestinations: string[];
}

export interface PayoutStatus extends PayoutLimits {
  spentInWindow: bigint;
  remainingInWindow: bigint;
  ledger: number;
}

export function payoutLimitsScVal(limits: PayoutLimits): xdr.ScVal {
  return struct({
    allowed_destinations: xdr.ScVal.scvVec(limits.allowedDestinations.map(address)),
    max_per_transfer: nativeToScVal(limits.maxPerTransfer, { type: 'i128' }),
    max_per_window: nativeToScVal(limits.maxPerWindow, { type: 'i128' }),
    window_seconds: nativeToScVal(limits.windowSeconds, { type: 'u64' }),
  });
}

/** Current limits and usage of a payout rule. */
export async function readPayoutStatus(
  rpc: RpcClient,
  networkPassphrase: string,
  params: { policy: string; account: string; ruleId: number },
): Promise<PayoutStatus> {
  const { value, ledger } = await simulateRead(rpc, networkPassphrase, {
    contract: params.policy,
    method: 'status',
    args: [address(params.account), u32(params.ruleId)],
  });
  const raw = scValToNative(value) as Record<string, unknown>;
  return {
    ledger,
    maxPerTransfer: raw['max_per_transfer'] as bigint,
    maxPerWindow: raw['max_per_window'] as bigint,
    windowSeconds: raw['window_seconds'] as bigint,
    spentInWindow: raw['spent_in_window'] as bigint,
    remainingInWindow: raw['remaining_in_window'] as bigint,
    allowedDestinations: raw['allowed_destinations'] as string[],
  };
}

export type PayoutRefusal =
  | { code: 'transfer_limit_exceeded'; limit: bigint }
  | { code: 'window_limit_exceeded'; remaining: bigint }
  | { code: 'destination_not_allowed' };

/** What the policy would refuse, checked without releasing a signature. */
export function checkPayout(
  status: PayoutStatus,
  payout: { amount: bigint; destinationBase: string },
): PayoutRefusal | null {
  if (payout.amount > status.maxPerTransfer) {
    return { code: 'transfer_limit_exceeded', limit: status.maxPerTransfer };
  }
  if (
    status.allowedDestinations.length > 0 &&
    !status.allowedDestinations.includes(payout.destinationBase)
  ) {
    return { code: 'destination_not_allowed' };
  }
  if (payout.amount > status.remainingInWindow) {
    return { code: 'window_limit_exceeded', remaining: status.remainingInWindow };
  }
  return null;
}

/** `token.transfer(from, to, amount)`; `to` may be any of G, M, C or W. */
export function transferCall(params: {
  token: string;
  from: string;
  to: string;
  amount: bigint;
}): ContractCall {
  return {
    contract: params.token,
    method: 'transfer',
    args: [
      address(params.from),
      address(params.to),
      nativeToScVal(params.amount, { type: 'i128' }),
    ],
  };
}
