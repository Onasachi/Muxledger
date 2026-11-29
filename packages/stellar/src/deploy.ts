import {
  Account,
  Address,
  hash,
  type Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { readContractInstance } from './asset.js';
import { sleep } from './retry.js';
import type { RpcClient } from './rpc.js';
import { parseSimulation } from './simulate.js';
import {
  externalSignerScVal,
  type PayoutLimits,
  payoutLimitsScVal,
  readContextRules,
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
  timeoutSeconds?: number;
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

  let tx = build(operation);
  if (operation.body.type === 'invokeHostFunction') {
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
}

export interface SharedContracts {
  ed25519Verifier: string;
  thresholdPolicy: string;
  payoutPolicy: string;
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
    ],
  });

  // Read the rules back rather than assuming the order the constructor used.
  const rules = await readContextRules(ctx.rpc, ctx.networkPassphrase, deployed.address);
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
