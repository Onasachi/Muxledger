import {
  Account,
  Address,
  type FeeBumpTransaction,
  hash,
  type Keypair,
  Operation,
  SorobanDataBuilder,
  StrKey,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { readContractInstance } from './asset.js';
import { sleep } from './retry.js';
import type { RpcClient } from './rpc.js';
import { parseResources, parseSimulation } from './simulate.js';
import {
  ADMIN_RULE_ID,
  type ContextRule,
  externalSignerScVal,
  type PayoutLimits,
  payoutLimitsScVal,
  readContextRules,
  readGuardians,
  readPayoutStatus,
  readThreshold,
} from './smart-account.js';
import { readSequence, withHeadroom } from './submit/direct.js';

export interface TxResult {
  hash: string;
  ledger: number;
  returnValue: xdr.ScVal | null;
}

/**
 * Builds, signs and sends a transaction from `source`, and waits for its result.
 * For deployment and admin tooling; payouts use a `Submitter`.
 */
export async function sendAndWait(params: {
  rpc: RpcClient;
  networkPassphrase: string;
  source: Keypair;
  operation: xdr.Operation;
  /** The footprint, for operations that do not imply one. */
  sorobanData?: xdr.SorobanTransactionData;
  timeoutSeconds?: number;
  /** Told the hash once it is signed, before anything is sent. */
  onSigned?: (txHash: string) => Promise<void>;
}): Promise<TxResult> {
  const { rpc, networkPassphrase, source, operation, timeoutSeconds = 60 } = params;
  const sequence = await readSequence(rpc, source);
  const build = (op: xdr.Operation, sorobanData?: xdr.SorobanTransactionData) =>
    new TransactionBuilder(new Account(source.publicKey(), sequence), {
      fee: '10000',
      networkPassphrase,
      ...(sorobanData && { sorobanData }),
    })
      .addOperation(op)
      .setTimeout(timeoutSeconds)
      .build();

  let tx = build(operation, params.sorobanData);
  if (params.sorobanData) {
    const simulated = parseResources(await rpc.simulateTransaction(tx.toXdr()));
    tx = build(operation, withHeadroom(simulated));
  } else if (operation.body.type === 'invokeHostFunction') {
    const simulated = parseSimulation(await rpc.simulateTransaction(tx.toXdr()));
    const { hostFunction, auth } = operation.body.invokeHostFunctionOp;
    tx = build(
      Operation.invokeHostFunction({
        func: hostFunction,
        auth: auth.length > 0 ? auth : simulated.auth,
      }),
      withHeadroom(simulated),
    );
  }
  tx.sign(source);
  await params.onSigned?.(Buffer.from(tx.hash()).toString('hex'));
  return sendSigned(rpc, tx, timeoutSeconds);
}

/**
 * Sends a transaction that is signed already, and waits for its result. Sending it again is safe:
 * it is applied once at most.
 */
export async function sendSigned(
  rpc: RpcClient,
  tx: Transaction | FeeBumpTransaction,
  timeoutSeconds = 60,
): Promise<TxResult> {
  const txHash = Buffer.from(tx.hash()).toString('hex');
  for (;;) {
    const sent = await rpc.sendTransaction(tx.toXdr());
    if (sent.status === 'ERROR') {
      const code = sent.errorResultXdr
        ? xdr.TransactionResult.fromXdr(sent.errorResultXdr, 'base64').result.type
        : 'unknown';
      throw new Error(`transaction refused: ${code}`);
    }
    if (sent.status !== 'TRY_AGAIN_LATER') break;
    await sleep(1_000);
  }

  const deadline = Date.now() + (timeoutSeconds + 10) * 1_000;
  while (Date.now() < deadline) {
    const result = await rpc.getTransaction(txHash);
    if (result.status === 'SUCCESS') {
      return { hash: txHash, ledger: result.ledger!, returnValue: returnValueOf(result) };
    }
    if (result.status === 'FAILED') {
      const why = (result.diagnosticEventsXdr ?? []).length > 0 ? ' (see diagnostic events)' : '';
      throw new Error(`transaction ${txHash} failed${why}`);
    }
    await sleep(500);
  }
  throw new Error(`transaction ${txHash} was not included in time`);
}

/** What a Soroban call returned, from the result of `getTransaction`. */
export function transactionReturnValue(result: unknown): xdr.ScVal | null {
  return returnValueOf(result);
}

function returnValueOf(result: unknown): xdr.ScVal | null {
  const metaXdr = (result as { resultMetaXdr?: string }).resultMetaXdr;
  if (!metaXdr) return null;
  const meta = xdr.TransactionMeta.fromXdr(metaXdr, 'base64');
  if (meta.type === 'v4') return meta.v4.sorobanMeta?.returnValue ?? null;
  if (meta.type === 'v3') return meta.v3.sorobanMeta?.returnValue ?? null;
  return null;
}

// ---------------------------------------------------------------- deployment

export interface DeployContext {
  rpc: RpcClient;
  networkPassphrase: string;
  /** Pays for, and is the deployer of, everything created. */
  source: Keypair;
}

export function wasmHash(wasm: Uint8Array): Uint8Array {
  return hash(wasm);
}

/** Uploads code unless the network already has it. Returns its hash. */
export async function uploadWasm(ctx: DeployContext, wasm: Uint8Array): Promise<Uint8Array> {
  const id = wasmHash(wasm);
  const { entries, latestLedger } = await ctx.rpc.getLedgerEntries([
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: new xdr.Hash(id) })),
  ]);
  const live = entries[0]?.liveUntilLedger ?? 0;
  if (entries.length === 0 || live < latestLedger) {
    await sendAndWait({ ...ctx, operation: Operation.uploadContractWasm({ wasm }) });
  }
  return id;
}

/** Address a contract will have when deployed by `deployer` with `salt`. */
export function contractAddress(
  deployer: string,
  salt: Uint8Array,
  networkPassphrase: string,
): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(networkPassphrase),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

/** Deploys a contract unless one already exists at its deterministic address. */
export async function deployContract(
  ctx: DeployContext,
  params: { wasmHash: Uint8Array; salt: Uint8Array; constructorArgs?: xdr.ScVal[] },
): Promise<{ address: string; created: boolean }> {
  const address = contractAddress(ctx.source.publicKey(), params.salt, ctx.networkPassphrase);
  const existing = await readContractInstance(ctx.rpc, address);
  if (existing.exists) {
    if (existing.wasmHash !== Buffer.from(params.wasmHash).toString('hex')) {
      throw new Error(`${address} already exists with different code`);
    }
    return { address, created: false };
  }
  await sendAndWait({
    ...ctx,
    operation: Operation.createCustomContract({
      address: new Address(ctx.source.publicKey()),
      wasmHash: params.wasmHash,
      salt: params.salt,
      constructorArgs: params.constructorArgs ?? [],
    }),
  });
  return { address, created: true };
}

/** Compiled contracts, see `contracts/`. */
export interface ContractArtifacts {
  pooledAccount: Uint8Array;
  payoutPolicy: Uint8Array;
  thresholdPolicy: Uint8Array;
  ed25519Verifier: Uint8Array;
  /** Passkeys, as signers of the accounts that their owners alone control. */
  webAuthnVerifier: Uint8Array;
  /** For owners who pay the network fees of what they approve. */
  feeForwarder: Uint8Array;
}

export interface SharedContracts {
  ed25519Verifier: string;
  thresholdPolicy: string;
  payoutPolicy: string;
  webAuthnVerifier: string;
  feeForwarder: string;
}

/** Deploys the stateless contracts that all pooled accounts can share. */
export async function deploySharedContracts(
  ctx: DeployContext,
  wasm: ContractArtifacts,
): Promise<SharedContracts> {
  const deploy = async (code: Uint8Array) => {
    const id = await uploadWasm(ctx, code);
    // Salted by code hash: same code, same address; new code, new address.
    return (await deployContract(ctx, { wasmHash: id, salt: id })).address;
  };
  return {
    ed25519Verifier: await deploy(wasm.ed25519Verifier),
    thresholdPolicy: await deploy(wasm.thresholdPolicy),
    payoutPolicy: await deploy(wasm.payoutPolicy),
    webAuthnVerifier: await deploy(wasm.webAuthnVerifier),
    feeForwarder: await deploy(wasm.feeForwarder),
  };
}

export interface PooledAccountConfig {
  /** ed25519 public keys of the business owners. */
  admins: Uint8Array[];
  /** How many of them must sign. */
  adminThreshold: number;
  /** ed25519 public key of the MuxLedger operator. */
  operator: Uint8Array;
  payouts: { token: string; limits: PayoutLimits }[];
  /** `G...` or `C...` addresses that can freeze the account, and do nothing else. */
  guardians: string[];
  /** Distinguishes several accounts of one deployer, e.g. environments. */
  salt: Uint8Array;
}

export interface DeployedAccount {
  account: string;
  /** Payout rule of each token. */
  rules: { token: string; ruleId: number }[];
  created: boolean;
}

/** Deploys a pooled account with its rules installed atomically. */
export async function deployPooledAccount(
  ctx: DeployContext,
  wasm: ContractArtifacts,
  shared: SharedContracts,
  config: PooledAccountConfig,
): Promise<DeployedAccount> {
  const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
  const address = (a: string) => new Address(a).toScVal();
  const signers = (keys: Uint8Array[]) =>
    xdr.ScVal.scvVec(
      keys.map((publicKey) => externalSignerScVal({ verifier: shared.ed25519Verifier, publicKey })),
    );
  const map = (entries: [xdr.ScVal, xdr.ScVal][]) =>
    xdr.ScVal.scvMap(
      entries
        .sort(([a], [b]) => Buffer.compare(Buffer.from(a.toXdr()), Buffer.from(b.toXdr())))
        .map(([key, val]) => new xdr.ScMapEntry({ key, val })),
    );

  const threshold = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: symbol('threshold'), val: xdr.ScVal.scvU32(config.adminThreshold) }),
  ]);
  const payouts = config.payouts.map(({ token, limits }): [xdr.ScVal, xdr.ScVal] => [
    address(token),
    map([[address(shared.payoutPolicy), payoutLimitsScVal(limits)]]),
  ]);

  const deployed = await deployContract(ctx, {
    wasmHash: await uploadWasm(ctx, wasm.pooledAccount),
    salt: config.salt,
    constructorArgs: [
      signers(config.admins),
      map([[address(shared.thresholdPolicy), threshold]]),
      signers([config.operator]),
      map(payouts),
      xdr.ScVal.scvVec(config.guardians.map(address)),
    ],
  });

  // Read the rules back rather than assuming the order the constructor used.
  const rules = await readContextRules(ctx.rpc, ctx.networkPassphrase, deployed.address);
  if (!deployed.created) {
    const differences = await differencesFrom(ctx, deployed.address, rules, config);
    if (differences.length > 0) {
      throw new Error(
        `${deployed.address} already exists and is configured differently: ${differences.join('; ')}`,
      );
    }
  }
  return {
    account: deployed.address,
    created: deployed.created,
    rules: config.payouts.map(({ token }) => {
      const rule = rules.find((r) => r.contract === token);
      if (!rule) throw new Error(`no payout rule for ${token}`);
      return { token, ruleId: rule.id };
    }),
  };
}

/**
 * Extends the life of a contract's instance and code to at least `ledgers` from now. Does
 * nothing, and returns null, if they live that long already.
 */
export async function extendContract(
  ctx: DeployContext & { contract: string; ledgers: number },
): Promise<TxResult | null> {
  const { rpc, networkPassphrase, source, contract, ledgers } = ctx;
  const { wasmHash } = await readContractInstance(rpc, contract);
  if (!wasmHash) throw new Error(`${contract} does not exist`);
  const keys = [
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ),
    xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: new xdr.Hash(Buffer.from(wasmHash, 'hex')) }),
    ),
  ];
  const { entries, latestLedger } = await rpc.getLedgerEntries(keys);
  if (entries.every((e) => (e.liveUntilLedger ?? 0) >= latestLedger + ledgers)) return null;
  return sendAndWait({
    rpc,
    networkPassphrase,
    source,
    operation: Operation.extendFootprintTtl({ extendTo: ledgers }),
    sorobanData: new SorobanDataBuilder().setReadOnly(keys).build(),
  });
}

/** Entries that one transaction extends at most. */
const KEEP_BATCH = 20;

/**
 * Extends the instance and code of each contract that has less than `below` ledgers left, to
 * `ledgers` from now, a few at a time. Stellar archives what nobody extends: an archived contract
 * keeps what it holds, but does nothing until it is restored. Returns the contracts it extended.
 */
export async function keepContracts(
  ctx: DeployContext,
  params: { contracts: string[]; ledgers: number; below: number },
): Promise<string[]> {
  const { rpc } = ctx;
  const latest = await rpc.getLatestLedger();
  const instanceKey = (contract: string) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
  const codeKey = (wasmHash: string) =>
    xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: new xdr.Hash(Buffer.from(wasmHash, 'hex')) }),
    );
  const due: string[] = [];
  const keys: xdr.LedgerKey[] = [];
  const codes = new Set<string>();
  for (const contract of new Set(params.contracts)) {
    const { exists, liveUntilLedger, wasmHash } = await readContractInstance(rpc, contract);
    if (!exists || !wasmHash) continue;
    codes.add(wasmHash);
    if ((liveUntilLedger ?? 0) - latest >= params.below) continue;
    due.push(contract);
    keys.push(instanceKey(contract));
  }
  // The code that they run, which lives as long as somebody extends it.
  const hashes = [...codes];
  for (let i = 0; i < hashes.length; i += KEEP_BATCH) {
    const batch = hashes.slice(i, i + KEEP_BATCH);
    // (Entries come back by key, and not at all if they are gone.)
    const { entries } = await rpc.getLedgerEntries(batch.map(codeKey));
    for (const entry of entries) {
      if ((entry.liveUntilLedger ?? 0) - latest < params.below) keys.push(entry.key);
    }
  }
  for (let i = 0; i < keys.length; i += KEEP_BATCH) {
    await sendAndWait({
      ...ctx,
      operation: Operation.extendFootprintTtl({ extendTo: params.ledgers }),
      sorobanData: new SorobanDataBuilder().setReadOnly(keys.slice(i, i + KEEP_BATCH)).build(),
    });
  }
  return due;
}

/** Where an existing account is not what was asked for. */
async function differencesFrom(
  ctx: DeployContext,
  account: string,
  rules: ContextRule[],
  config: PooledAccountConfig,
): Promise<string[]> {
  const { rpc, networkPassphrase } = ctx;
  const keysOf = (rule: ContextRule | undefined) =>
    (rule?.signers ?? [])
      .map((s) => (s.kind === 'external' ? Buffer.from(s.publicKey).toString('hex') : s.address))
      .sort()
      .join();
  const hex = (keys: Uint8Array[]) =>
    keys
      .map((k) => Buffer.from(k).toString('hex'))
      .sort()
      .join();

  const differences: string[] = [];
  const compare = (what: string, is: unknown, wanted: unknown) => {
    if (is !== wanted) differences.push(`${what} is ${is}, not ${wanted}`);
  };
  const admin = rules.find((r) => r.id === ADMIN_RULE_ID);
  if (keysOf(admin) !== hex(config.admins)) differences.push('it has other admins');
  const policy = admin?.policies[0]?.address;
  if (policy) {
    const params = { policy, account, ruleId: ADMIN_RULE_ID };
    const threshold = await readThreshold(rpc, networkPassphrase, params);
    compare('the admin threshold', threshold, config.adminThreshold);
  }
  for (const { token, limits } of config.payouts) {
    const rule = rules.find((r) => r.contract === token);
    if (!rule?.policies[0]) {
      differences.push(`it has no payout rule for ${token}`);
      continue;
    }
    if (keysOf(rule) !== hex([config.operator])) differences.push('it has another operator');
    const status = await readPayoutStatus(rpc, networkPassphrase, {
      policy: rule.policies[0].address,
      account,
      ruleId: rule.id,
    });
    compare('the limit per transfer', status.maxPerTransfer, limits.maxPerTransfer);
    compare('the limit per window', status.maxPerWindow, limits.maxPerWindow);
    compare('the window', status.windowSeconds, limits.windowSeconds);
    compare(
      'the allow-list',
      [...status.allowedDestinations].sort().join(),
      [...limits.allowedDestinations].sort().join(),
    );
  }
  const { guardians } = await readGuardians(rpc, networkPassphrase, account);
  if ([...guardians].sort().join() !== [...config.guardians].sort().join()) {
    differences.push('it has other guardians');
  }
  return differences;
}
