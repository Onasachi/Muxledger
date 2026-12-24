import {
  Account,
  Address,
  Asset,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  StrKey,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { parseAddress } from './address.js';
import { readContractInstance } from './asset.js';
import {
  type ContractArtifacts,
  type DeployContext,
  deployContract,
  type SharedContracts,
  sendSigned,
  type TxResult,
  uploadWasm,
} from './deploy.js';
import type { RpcClient } from './rpc.js';
import type { Ed25519Signer } from './signer/types.js';
import {
  type ContractCall,
  hostFunction,
  parseSimulation,
  simulationTransaction,
} from './simulate.js';
import {
  ADMIN_RULE_ID,
  attachSignatures,
  authEntryDigest,
  type ContextRule,
  type ExternalSigner,
  externalSignerScVal,
  type PayoutLimits,
  payoutLimitsScVal,
  randomNonce,
  readContextRules,
  readGuardians,
  readThreshold,
  signAuthEntry,
  transferCall,
  unsignedAuthEntry,
  v2Credentials,
} from './smart-account.js';
import { withHeadroom } from './submit/direct.js';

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

// ---------------------------------------------------------------- what an owner approves

/** Adds a signer to the owner's rule of an account: a backup device. The owner approves it. */
export function addSignerCall(account: string, signer: ExternalSigner): ContractCall {
  return {
    contract: account,
    method: 'add_signer',
    args: [xdr.ScVal.scvU32(ADMIN_RULE_ID), externalSignerScVal(signer)],
  };
}

// ---------------------------------------------------------------- allowances

/**
 * An allowance: a rule that the owner adds to their own account, with which one key of a
 * business's (the spender) can move up to `amount` of one token at a time, and `perPeriod` in any
 * `periodSeconds`, to one address only, until it ends. The shared payout policy enforces that on
 * the network (contracts/payout-policy); the owner can end it whenever they like.
 */
export interface AllowanceTerms {
  /** The owner's account, C... */
  account: string;
  /** The contract of the asset. */
  token: string;
  /** The business's ed25519 public key, G...: it signs transfers under the rule. */
  spender: string;
  /** The shared ed25519 verifier, which checks the spender's signatures. */
  verifier: string;
  /** The shared payout policy, which holds the limits. */
  policy: string;
  /** The most of one transfer, in the asset's smallest unit. */
  amount: bigint;
  /** The most in any `periodSeconds`. */
  perPeriod: bigint;
  periodSeconds: number;
  /** The one address that it pays to: G, C, M or W. M and W count as their base address. */
  destination: string;
  /** The last ledger at which it works; null for no end but the owner's. */
  validUntilLedger: number | null;
}

/** The name of an allowance's rule, on the network. */
export const ALLOWANCE_RULE_NAME = 'allowance';
/** What the payout policy takes, at least and at most (contracts/payout-policy). */
const MIN_PERIOD = 3_600;
const MAX_PERIOD = 31_536_000;

/** Ledgers close about every five seconds. */
export const LEDGER_SECONDS = 5;

/** The ledger that closes at about `time`, reckoned from the latest one, at five seconds each. */
export function ledgerAt(time: Date, latestLedger: number, now = Date.now()): number {
  const seconds = (time.getTime() - now) / 1_000;
  return latestLedger + Math.max(0, Math.ceil(seconds / LEDGER_SECONDS));
}

/** The limits of an allowance, as the payout policy keeps them. */
export function allowanceLimits(terms: AllowanceTerms): PayoutLimits {
  if (terms.amount <= 0n || terms.perPeriod < terms.amount || terms.perPeriod >= 2n ** 127n) {
    throw new Error('an allowance takes a positive amount, and at least as much per period');
  }
  if (
    !Number.isInteger(terms.periodSeconds) ||
    terms.periodSeconds < MIN_PERIOD ||
    terms.periodSeconds > MAX_PERIOD
  ) {
    throw new Error(`an allowance's period is ${MIN_PERIOD} to ${MAX_PERIOD} seconds`);
  }
  return {
    maxPerTransfer: terms.amount,
    maxPerWindow: terms.perPeriod,
    windowSeconds: BigInt(terms.periodSeconds),
    // The policy keeps base addresses, and compares M... and W... destinations by theirs.
    allowedDestinations: [parseAddress(terms.destination).base],
  };
}

/** Adds an allowance's rule to the owner's account: `add_context_rule`. The owner approves it. */
export function addAllowanceCall(terms: AllowanceTerms): ContractCall {
  if (!StrKey.isValidEd25519PublicKey(terms.spender)) {
    throw new Error('the spender is the G... public key of an ed25519 key');
  }
  if (
    terms.validUntilLedger !== null &&
    (!Number.isInteger(terms.validUntilLedger) ||
      terms.validUntilLedger < 1 ||
      terms.validUntilLedger > 0xffffffff)
  ) {
    throw new Error('valid_until is a ledger number');
  }
  const limits = allowanceLimits(terms);
  return {
    contract: terms.account,
    method: 'add_context_rule',
    args: [
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('CallContract'), new Address(terms.token).toScVal()]),
      xdr.ScVal.scvString(ALLOWANCE_RULE_NAME),
      terms.validUntilLedger === null
        ? xdr.ScVal.scvVoid()
        : xdr.ScVal.scvU32(terms.validUntilLedger),
      xdr.ScVal.scvVec([
        externalSignerScVal({
          verifier: terms.verifier,
          publicKey: StrKey.decodeEd25519PublicKey(terms.spender),
        }),
      ]),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: new Address(terms.policy).toScVal(),
          val: payoutLimitsScVal(limits),
        }),
      ]),
    ],
  };
}

/** Removes a rule of the owner's account, which ends an allowance: `remove_context_rule`. */
export function removeRuleCall(account: string, ruleId: number): ContractCall {
  if (!Number.isInteger(ruleId) || ruleId <= ADMIN_RULE_ID || ruleId > 0xffffffff) {
    throw new Error("an allowance's rule is a number above 0");
  }
  return { contract: account, method: 'remove_context_rule', args: [xdr.ScVal.scvU32(ruleId)] };
}

/** The ID of the rule that `add_context_rule` returned, from a transaction's return value. */
export function addedRuleId(returnValue: xdr.ScVal | null): number | null {
  if (!returnValue) return null;
  try {
    const rule = scValToNative(returnValue) as { id?: unknown };
    return typeof rule?.id === 'number' && Number.isInteger(rule.id) ? rule.id : null;
  } catch {
    return null;
  }
}

/** The ledger until which an entry's `add_context_rule` works: null for none. Throws if it is none. */
export function allowanceValidUntil(entry: string): number | null {
  const root = xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64').rootInvocation.function;
  if (root.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('not a call');
  const { functionName, args } = root.contractFn;
  if (functionName.toString() !== 'add_context_rule' || args.length !== 5) {
    throw new Error('it adds no rule');
  }
  const until = args[2]!;
  if (until.type === 'scvVoid') return null;
  if (until.type !== 'scvU32') throw new Error('its end is not a ledger');
  return scValToNative(until) as number;
}

/**
 * For the business: its spender key's signature of a transfer under an allowance, rule `ruleId`
 * of the customer's account, from that account to `to`. Anybody can then send it, with
 * `Operation.invokeHostFunction({ func: hostFunction(call), auth: [entry] })` (as `sendAndWait`
 * does). The network refuses it beyond the allowance's limits, to any other address, or once the
 * allowance ended.
 */
export async function allowanceTransfer(params: {
  rpc: RpcClient;
  networkPassphrase: string;
  account: string;
  ruleId: number;
  token: string;
  to: string;
  amount: bigint;
  spender: Ed25519Signer;
  /** How many ledgers from now the signature can be used: 60 (about five minutes) unless said. */
  ledgers?: number;
}): Promise<{ call: ContractCall; entry: xdr.SorobanAuthorizationEntry }> {
  const { rpc, networkPassphrase } = params;
  const key = Buffer.from(await params.spender.publicKey());
  const rule = (await readContextRules(rpc, networkPassphrase, params.account)).find(
    (r) => r.id === params.ruleId,
  );
  const signer = rule?.signers.find(
    (s) => s.kind === 'external' && Buffer.from(s.publicKey).equals(key),
  );
  if (!rule || signer?.kind !== 'external') {
    throw new Error(`rule ${params.ruleId} of ${params.account} is no allowance of this key`);
  }
  const call = transferCall({
    token: params.token,
    from: params.account,
    to: params.to,
    amount: params.amount,
  });
  const entry = await signAuthEntry({
    entry: unsignedAuthEntry({
      account: params.account,
      call,
      nonce: randomNonce(),
      expirationLedger: (await rpc.getLatestLedger()) + (params.ledgers ?? 60),
    }),
    contextRuleId: params.ruleId,
    verifier: signer.verifier,
    signer: params.spender,
    networkPassphrase,
  });
  return { call, entry };
}

/**
 * What the owner of an account signs with a passkey, to authorize `call`: an authorization entry,
 * and its digest, which is the challenge of the passkey. It can be used until `expirationLedger`,
 * and once.
 */
export function passkeyAuthorization(params: {
  account: string;
  call: ContractCall;
  expirationLedger: number;
  networkPassphrase: string;
}): { entry: xdr.SorobanAuthorizationEntry; challenge: Uint8Array } {
  const entry = unsignedAuthEntry({
    account: params.account,
    call: params.call,
    nonce: randomNonce(),
    expirationLedger: params.expirationLedger,
  });
  return {
    entry,
    challenge: authEntryDigest(entry, [ADMIN_RULE_ID], params.networkPassphrase),
  };
}

/** The entry, signed with the passkey's answer to its challenge. */
export function attachPasskeySignature(
  entry: xdr.SorobanAuthorizationEntry,
  signer: ExternalSigner,
  answer: { signature: Uint8Array; authenticatorData: Uint8Array; clientDataJSON: Uint8Array },
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  return attachSignatures(
    entry,
    [{ signer, signature: webAuthnSignature(answer) }],
    ownerRules(entry),
    networkPassphrase,
  );
}

/**
 * The owner's rule for each call that an entry authorizes: the account checks one rule per call,
 * in order, and its owner's rule allows any.
 */
export function ownerRules(entry: xdr.SorobanAuthorizationEntry): number[] {
  const count = (node: xdr.SorobanAuthorizedInvocation): number =>
    1 + node.subInvocations.reduce((n, sub) => n + count(sub), 0);
  return Array.from({ length: count(entry.rootInvocation) }, () => ADMIN_RULE_ID);
}

/**
 * What the owner of an account signs with a passkey to make `call` and pay back `fee` of
 * `feeToken` to `collector`, through the fee forwarder (contracts/fee-forwarder): one entry, one
 * challenge, one approval. A fee of zero pays nothing back.
 */
export function passkeyForwardAuthorization(params: {
  account: string;
  forwarder: string;
  feeToken: string;
  fee: bigint;
  collector: string;
  call: ContractCall;
  expirationLedger: number;
  networkPassphrase: string;
}): { entry: xdr.SorobanAuthorizationEntry; challenge: Uint8Array } {
  const unsigned = unsignedAuthEntry({
    account: params.account,
    call: forwardCall(params),
    nonce: randomNonce(),
    expirationLedger: params.expirationLedger,
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: unsigned.credentials,
    rootInvocation: forwardInvocation(params),
  });
  return {
    entry,
    challenge: authEntryDigest(entry, ownerRules(entry), params.networkPassphrase),
  };
}

/** What an entry authorizes for `call`, with `sub` beneath it. */
function invocation(
  call: ContractCall,
  sub: xdr.SorobanAuthorizedInvocation[] = [],
): xdr.SorobanAuthorizedInvocation {
  const func = hostFunction(call);
  if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unreachable');
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      func.invokeContract,
    ),
    subInvocations: sub,
  });
}

/**
 * What a forwarded call authorizes: the forwarder's call, and beneath it what the forwarder calls,
 * in the order that it calls them: the fee, then the call.
 */
export function forwardInvocation(params: {
  account: string;
  forwarder: string;
  feeToken: string;
  fee: bigint;
  collector: string;
  call: ContractCall;
}): xdr.SorobanAuthorizedInvocation {
  return invocation(forwardCall(params), [
    ...(params.fee > 0n
      ? [
          invocation({
            contract: params.feeToken,
            method: 'transfer',
            args: [
              new Address(params.account).toScVal(),
              new Address(params.collector).toScVal(),
              nativeToScVal(params.fee, { type: 'i128' }),
            ],
          }),
        ]
      : []),
    invocation(params.call),
  ]);
}

/** The forwarder's call: pay `fee` back, and make `call`. */
export function forwardCall(params: {
  account: string;
  forwarder: string;
  feeToken: string;
  fee: bigint;
  collector: string;
  call: ContractCall;
}): ContractCall {
  return {
    contract: params.forwarder,
    method: 'forward',
    args: [
      new Address(params.account).toScVal(),
      new Address(params.feeToken).toScVal(),
      nativeToScVal(params.fee, { type: 'i128' }),
      new Address(params.collector).toScVal(),
      new Address(params.call.contract).toScVal(),
      xdr.ScVal.scvSymbol(params.call.method),
      xdr.ScVal.scvVec(params.call.args),
    ],
  };
}

/** Stroops that a passkey's signature adds to a call, beyond what simulating it says. */
const PASSKEY_ALLOWANCE = 150_000n;
/** Stroops that paying the fee back adds, when the account has nothing yet to simulate it with. */
const TRANSFER_ALLOWANCE = 100_000n;
/** What the network takes for including a transaction, on top of its resources. */
const INCLUSION_FEE = 10_000n;

/**
 * The network fee of a forwarded call, as its owner pays it back: what simulating it says, with
 * the checking of a passkey's signature and some headroom. (A passkey payment came to about 0.026
 * XLM on Testnet, end of 2026.) What it really costs, whoever submits it pays. An account that has
 * no XLM yet cannot even simulate paying it back: then that is reckoned rather than simulated.
 */
export async function forwardFee(
  rpc: RpcClient,
  networkPassphrase: string,
  params: {
    account: string;
    forwarder: string;
    feeToken: string;
    collector: string;
    call: ContractCall;
    /** Whether the account has some of `feeToken` to simulate paying it back with. */
    canPay: boolean;
  },
): Promise<bigint> {
  const simulated = parseSimulation(
    await rpc.simulateTransaction(
      simulationTransaction(
        hostFunction(forwardCall({ ...params, fee: params.canPay ? 1n : 0n })),
        [],
        networkPassphrase,
      ).toXDR(),
      'record',
    ),
  );
  const resources =
    BigInt(simulated.transactionData.resourceFee.toString()) +
    (params.canPay ? 0n : TRANSFER_ALLOWANCE);
  return ((resources + PASSKEY_ALLOWANCE) * 13n) / 10n + INCLUSION_FEE;
}

/**
 * A transaction of a wallet's own account, for the wallet to sign as it is: wallets show what it
 * does, and sign it with the account's own key. Whoever sponsors it pays its fee, in a fee bump;
 * the account needs no XLM for that. It can be applied until `expirationLedger`, and once.
 */
export async function prepareWalletTransaction(params: {
  rpc: RpcClient;
  networkPassphrase: string;
  account: string;
  call: ContractCall;
  /** How many ledgers from now it can be applied for. */
  ledgers: number;
  /** The account pays its fee itself, rather than whoever sponsors it in a fee bump. */
  paysOwnFee?: boolean;
}): Promise<{ transaction: Transaction; expirationLedger: number }> {
  const { rpc, networkPassphrase, account } = params;
  if (!StrKey.isValidEd25519PublicKey(account)) throw new Error(`${account} is not a G... account`);
  const { entries, latestLedger } = await rpc.getLedgerEntries([
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() }),
    ),
  ]);
  const data = entries[0]?.data;
  if (data?.type !== 'account') throw new Error(`the account ${account} does not exist`);
  const sequence = data.account.seqNum.toString();
  const expirationLedger = latestLedger + params.ledgers;
  const build = (auth: xdr.SorobanAuthorizationEntry[], sorobanData?: xdr.SorobanTransactionData) =>
    new TransactionBuilder(new Account(account, sequence), {
      // (Unless it pays its own fee, its fee is never charged: the sponsor's fee bump pays.)
      fee: params.paysOwnFee ? '10000' : '100',
      networkPassphrase,
      ...(sorobanData && { sorobanData }),
      ledgerbounds: { minLedger: 0, maxLedger: expirationLedger },
    })
      .addOperation(Operation.invokeHostFunction({ func: hostFunction(params.call), auth }))
      .setTimeout(0)
      .build();
  const simulated = parseSimulation(await rpc.simulateTransaction(build([]).toXDR()));
  for (const entry of simulated.auth) {
    if (entry.credentials.type !== 'sorobanCredentialsSourceAccount') {
      throw new Error("this call needs more than the account's own signature");
    }
  }
  return { transaction: build(simulated.auth, withHeadroom(simulated)), expirationLedger };
}

/**
 * What a wallet signed, if it is exactly the transaction that was prepared, signed by the account.
 * Wallets hand back the whole envelope; nothing but the signature may differ.
 */
export function checkWalletTransaction(params: {
  prepared: string;
  signed: string;
  account: string;
  networkPassphrase: string;
}): Transaction {
  const prepared = TransactionBuilder.fromXDR(params.prepared, params.networkPassphrase);
  let signed: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(params.signed, params.networkPassphrase);
    if (!('operations' in parsed)) throw new Error('a fee bump');
    signed = parsed as Transaction;
  } catch {
    throw new Error('the wallet handed back something that is not a transaction');
  }
  if (!Buffer.from(signed.hash()).equals(Buffer.from(prepared.hash()))) {
    throw new Error('the wallet signed another transaction than the one prepared: ask again');
  }
  const key = Keypair.fromPublicKey(params.account);
  const ok = signed.signatures.some((s) => {
    try {
      return key.verify(signed.hash(), Buffer.from(s.signature.value));
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error('the transaction is not signed by the account');
  return signed;
}

/**
 * Sends what an account's wallet signed, with `sponsor` paying its fee, and waits for the result.
 * Sending it again, in another fee bump, is safe: the account's transaction is applied once.
 */
export async function sendSponsored(params: {
  rpc: RpcClient;
  networkPassphrase: string;
  sponsor: Keypair;
  transaction: Transaction;
  onSigned?: (txHash: string) => Promise<void>;
}): Promise<TxResult> {
  const { transaction, sponsor } = params;
  const envelope = transaction.toEnvelope();
  if (envelope.type !== 'envelopeTypeTx' || envelope.v1.tx.ext.type !== 'sorobanData') {
    throw new Error('not a Soroban transaction of an account');
  }
  const resourceFee = BigInt(envelope.v1.tx.ext.sorobanData.resourceFee.toString());
  const bump = TransactionBuilder.buildFeeBumpTransaction(
    sponsor,
    // Per operation, for both transactions: what the network asks of a Soroban call, and more.
    (resourceFee + 20_000n).toString(),
    transaction,
    params.networkPassphrase,
  );
  bump.sign(sponsor);
  await params.onSigned?.(Buffer.from(bump.hash()).toString('hex'));
  return sendSigned(params.rpc, bump);
}

// ---------------------------------------------------------------- what the signing page checks

/**
 * What a customer is shown, and so all that their passkey may be asked to sign: a payment out of
 * their account, with the network fee that they pay back if they do; a new signer for it; an
 * allowance for a business; or the end of one.
 */
export type ShownApproval =
  | {
      kind: 'payment';
      account: string;
      /** The contract of the asset. */
      token: string;
      amount: bigint;
      destination: string;
      /**
       * The most that they pay back of the network fee, in stroops of XLM, as they are shown it;
       * null when the business pays it.
       */
      fee: bigint | null;
    }
  | { kind: 'add_device'; account: string; signer: ExternalSigner }
  | ({ kind: 'allowance' } & AllowanceTerms)
  | { kind: 'end_allowance'; account: string; ruleId: number };

/** The forwarder, fee and collector of a forwarded call, or null if it is not one. */
function forwardedBy(
  node: xdr.SorobanAuthorizedInvocation,
): { forwarder: string; fee: bigint; collector: string } | null {
  if (node.function.type !== 'sorobanAuthorizedFunctionTypeContractFn') return null;
  const { contractAddress, functionName, args } = node.function.contractFn;
  if (functionName.toString() !== 'forward' || args.length !== 7) return null;
  const [, , fee, collector] = args as [xdr.ScVal, xdr.ScVal, xdr.ScVal, xdr.ScVal];
  if (fee.type !== 'scvI128') return null;
  try {
    return {
      forwarder: Address.fromScAddress(contractAddress).toString(),
      fee: scValToNative(fee) as bigint,
      collector: Address.fromScVal(collector).toString(),
    };
  } catch {
    return null;
  }
}

/**
 * Checks that what a passkey is asked to sign is what its customer is shown, and nothing more:
 * that the entry authorizes exactly that, for that account, and that the challenge is the entry's
 * digest on this network. A passkey signs a digest, and shows nothing of what it is; this is what
 * makes the page that shows it, and not whoever prepared the entry, the judge of what the customer
 * approves.
 *
 * A payment goes straight to the token, or through a fee forwarder that pays back, in XLM and
 * before it, no more than the fee shown. A forwarder can make no other call with the approval:
 * each call that it makes for the account is in the entry. Throws an Error that says what differs.
 */
export function checkPasskeyApproval(params: {
  /** The entry, as XDR in base64. */
  entry: string;
  challenge: Uint8Array;
  shown: ShownApproval;
  networkPassphrase: string;
}): void {
  const { shown, networkPassphrase } = params;
  let entry: xdr.SorobanAuthorizationEntry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXDR(params.entry, 'base64');
  } catch {
    throw new Error('it is not an authorization entry');
  }
  const account = Address.fromScAddress(v2Credentials(entry).address).toString();
  if (account !== shown.account) throw new Error(`it is for ${account}, not for the account shown`);
  const root = entry.rootInvocation.toXDR('base64');
  const is = (expected: xdr.SorobanAuthorizedInvocation) => root === expected.toXDR('base64');
  if (shown.kind === 'add_device') {
    if (!is(invocation(addSignerCall(shown.account, shown.signer)))) {
      throw new Error('it adds another signer than the new device');
    }
  } else if (shown.kind === 'allowance') {
    if (!is(invocation(addAllowanceCall(shown)))) throw new Error('it is not the allowance shown');
  } else if (shown.kind === 'end_allowance') {
    if (!is(invocation(removeRuleCall(shown.account, shown.ruleId)))) {
      throw new Error('it does not end the allowance shown, and nothing else');
    }
  } else {
    const call = transferCall({
      token: shown.token,
      from: shown.account,
      to: shown.destination,
      amount: shown.amount,
    });
    if (!is(invocation(call))) {
      const forwarded = forwardedBy(entry.rootInvocation);
      if (!forwarded) throw new Error('it is not the payment shown');
      if (shown.fee === null) throw new Error('it pays a network fee back, and none is shown');
      if (forwarded.fee > shown.fee) {
        throw new Error(`it pays back ${forwarded.fee} stroops of fee, more than ${shown.fee}`);
      }
      const expected = forwardInvocation({
        account: shown.account,
        ...forwarded,
        feeToken: Asset.native().contractId(networkPassphrase),
        call,
      });
      if (!is(expected)) throw new Error('it is not the payment shown');
    }
  }
  const digest = authEntryDigest(entry, ownerRules(entry), networkPassphrase);
  if (!Buffer.from(digest).equals(Buffer.from(params.challenge))) {
    throw new Error('the challenge is not the digest of what it authorizes');
  }
}

// ---------------------------------------------------------------- what the signing page checks of a new account

/**
 * The code of the contracts that a customer's account is made of, in this build: the SHA-256 of
 * each wasm, as `contracts/artifacts/SHA256SUMS` has them (a test keeps them equal).
 */
export const ACCOUNT_CODE = {
  account: '4077e61267e3e8ecdb0f743b1531f6773a4f7d6477a367977b7a44c2aa0e0191',
  verifier: '8d180314a1829cb9f7818888dee629567b0ad98fe8eb4f8c53d84322af2f5173',
  threshold: '25702c88798d1a8dc0dd5ff934197acd438042d1ee409530b5299a03e5fca5fb',
} as const;

/**
 * The code of the shared contracts that an allowance names, in this build (as SHA256SUMS has
 * them): its spender's signatures are checked by this ed25519 verifier, and its limits kept by
 * this payout policy, the shared ones that this build deploys.
 */
export const ALLOWANCE_CODE = {
  verifier: 'e322eb2edc9ec43ccacbe3a78430878054002f5f5f5f931cf203eccd6e7bd67a',
  policy: 'bb8b25704a1a8cd3379c6986f2be6dbb38121e1d6909a70460c88cf90b56919a',
} as const;

/** What the check of a new account reads of the network. */
export interface AccountReader {
  /** The SHA-256 of the code that a contract runs, in hex; null when there is none. */
  code(contract: string): Promise<string | null>;
  rules(account: string): Promise<ContextRule[]>;
  threshold(policy: string, account: string, ruleId: number): Promise<number | null>;
  guardians(account: string): Promise<string[]>;
}

/** Reads it of the network, through an RPC. */
export function chainReader(rpc: RpcClient, networkPassphrase: string): AccountReader {
  return {
    code: async (contract) => {
      const { exists, wasmHash } = await readContractInstance(rpc, contract);
      return exists ? wasmHash : null;
    },
    rules: (account) => readContextRules(rpc, networkPassphrase, account),
    threshold: (policy, account, ruleId) =>
      readThreshold(rpc, networkPassphrase, { policy, account, ruleId }),
    guardians: async (account) => (await readGuardians(rpc, networkPassphrase, account)).guardians,
  };
}

/** A new account that is not its customer's alone, and why. */
export class AccountCheckError extends Error {}

/**
 * Checks, on the network, that an account that was just made for a customer is theirs alone: it
 * runs this build's account code, its only rule is its owner's, whose only signer is their passkey,
 * checked by this build's WebAuthn verifier, under this build's threshold policy at one signature,
 * and it has no guardian. At set-up the customer signs nothing, and whoever deployed it chose all
 * of that: this is how the page that shows it knows. Throws an AccountCheckError that says what
 * differs; anything else thrown is about reading the network.
 */
export async function checkNewAccount(
  read: AccountReader,
  params: { account: string; keyData: Uint8Array; code?: typeof ACCOUNT_CODE },
): Promise<void> {
  const code = params.code ?? ACCOUNT_CODE;
  const runs = async (contract: string, expected: string, what: string) => {
    const running = await read.code(contract);
    if (running === null) throw new AccountCheckError(`its ${what} does not exist`);
    if (running !== expected) throw new AccountCheckError(`its ${what} runs other code`);
  };
  // Its own code first: what it says of itself is worth what that code is.
  await runs(params.account, code.account, 'account');
  const rules = await read.rules(params.account);
  const [owner] = rules;
  if (
    rules.length !== 1 ||
    !owner ||
    owner.id !== ADMIN_RULE_ID ||
    owner.contract !== null ||
    owner.validUntil !== null
  ) {
    throw new AccountCheckError("it has another rule than its owner's");
  }
  const [signer] = owner.signers;
  if (
    owner.signers.length !== 1 ||
    signer?.kind !== 'external' ||
    !Buffer.from(signer.publicKey).equals(Buffer.from(params.keyData))
  ) {
    throw new AccountCheckError('its owner is not this passkey alone');
  }
  await runs(signer.verifier, code.verifier, 'verifier');
  const [policy] = owner.policies;
  if (owner.policies.length !== 1 || !policy) {
    throw new AccountCheckError("its owner's rule has another policy");
  }
  await runs(policy.address, code.threshold, 'policy');
  const threshold = await read.threshold(policy.address, params.account, ADMIN_RULE_ID);
  if (threshold !== 1) {
    throw new AccountCheckError(`it takes ${threshold ?? 'no'} signatures, not one`);
  }
  if ((await read.guardians(params.account)).length > 0) {
    throw new AccountCheckError('it has a guardian');
  }
}
