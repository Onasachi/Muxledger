import { Address, Asset, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { RpcClient } from './rpc.js';
import { simulateRead } from './simulate.js';

/** Stellar Asset Contracts always use 7 decimals. */
export const SAC_DECIMALS = 7;

export interface AssetIdentity {
  code: string;
  /** Null for the native asset. */
  issuer: string | null;
}

/** Parses `native`, `XLM` or `CODE:ISSUER`. */
export function parseAsset(text: string): AssetIdentity {
  if (text === 'native' || text === 'XLM') return { code: 'XLM', issuer: null };
  const [code, issuer, ...rest] = text.split(':');
  if (!code || !issuer || rest.length > 0) {
    throw new Error(`expected "native" or "CODE:ISSUER", got "${text}"`);
  }
  new Asset(code, issuer); // validates both
  return { code, issuer };
}

export function formatAsset({ code, issuer }: AssetIdentity): string {
  return issuer === null ? 'native' : `${code}:${issuer}`;
}

/**
 * Contract ID reserved for an asset's Stellar Asset Contract.
 *
 * The ID is a hash of the asset and the network, so nothing but that asset's SAC
 * can ever live there. Deriving it is therefore proof that a token is a SAC, which
 * no on-chain metadata a contract reports about itself could be.
 */
export function assetContractId(asset: AssetIdentity, networkPassphrase: string): string {
  const native = asset.issuer === null;
  return (native ? Asset.native() : new Asset(asset.code, asset.issuer!)).contractId(
    networkPassphrase,
  );
}

export interface ContractInstanceInfo {
  exists: boolean;
  isStellarAsset: boolean;
  wasmHash: string | null;
  /** When the instance is archived unless it is touched, and the ledger this was read at. */
  liveUntilLedger: number | null;
  ledger: number;
}

export async function readContractInstance(
  rpc: RpcClient,
  contractId: string,
): Promise<ContractInstanceInfo> {
  const { entries, latestLedger } = await rpc.getLedgerEntries([
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ),
  ]);
  const data = entries[0]?.data;
  if (data?.type !== 'contractData' || data.contractData.val.type !== 'scvContractInstance') {
    return {
      exists: false,
      isStellarAsset: false,
      wasmHash: null,
      liveUntilLedger: null,
      ledger: latestLedger,
    };
  }
  const { executable } = data.contractData.val.instance;
  return {
    exists: true,
    isStellarAsset: executable.type === 'contractExecutableStellarAsset',
    wasmHash: executable.type === 'contractExecutableWasm' ? executable.wasmHash.toString() : null,
    liveUntilLedger: entries[0]?.liveUntilLedger ?? null,
    ledger: latestLedger,
  };
}

/** Names of the functions that contract code exports. */
export async function readContractExports(rpc: RpcClient, wasmHash: string): Promise<Set<string>> {
  const { entries } = await rpc.getLedgerEntries([
    xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: new xdr.Hash(Buffer.from(wasmHash, 'hex')) }),
    ),
  ]);
  const data = entries[0]?.data;
  if (data?.type !== 'contractCode') throw new Error(`no code ${wasmHash} on this network`);
  return wasmExports(data.contractCode.code);
}

/** Reads the export section of a WebAssembly module, without running or compiling it. */
export function wasmExports(code: Uint8Array): Set<string> {
  let at = 8; // magic and version
  const u32 = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = code[at++];
      if (byte === undefined || shift > 28) throw new Error('not a WebAssembly module');
      value |= (byte & 0x7f) << shift;
      if (byte < 0x80) return value >>> 0;
    }
  };
  const names = new Set<string>();
  while (at < code.length) {
    const section = code[at++];
    const size = u32();
    if (section !== 7) {
      at += size;
      continue;
    }
    for (let left = u32(); left > 0; left--) {
      const length = u32();
      names.add(Buffer.from(code.subarray(at, at + length)).toString());
      at += length + 1; // the name, and what kind of thing it is
      u32();
    }
    break;
  }
  return names;
}

export interface TokenBalance {
  amount: bigint;
  /** The exact ledger the balance was read at. */
  ledger: number;
  /** False if the issuer has frozen this balance. */
  authorized: boolean;
  /** Ledger at which the balance entry is archived unless it is touched. */
  liveUntilLedger: number | null;
}

/**
 * Reads a contract's SAC balance and the ledger it was read at.
 *
 * The balance entry of a contract has a time-to-live and is archived when it goes
 * untouched for about a month. An archived entry looks absent to
 * `getLedgerEntries` although the money is still there, so absence is
 * double-checked by simulating `balance()`, which sees through archival.
 */
export async function readTokenBalance(
  rpc: RpcClient,
  token: string,
  holder: string,
  networkPassphrase: string,
): Promise<TokenBalance> {
  const holderAddress = new Address(holder);
  const { entries, latestLedger } = await rpc.getLedgerEntries([
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(token).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), holderAddress.toScVal()]),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ),
  ]);

  const entry = entries[0];
  const live = entry?.liveUntilLedger === undefined || entry.liveUntilLedger >= latestLedger;
  if (entry && live && entry.data.type === 'contractData') {
    const value = scValToNative(entry.data.contractData.val) as {
      amount: bigint;
      authorized: boolean;
    };
    return {
      amount: value.amount,
      authorized: value.authorized,
      ledger: latestLedger,
      liveUntilLedger: entry.liveUntilLedger ?? null,
    };
  }

  const simulated = await simulateRead(rpc, networkPassphrase, {
    contract: token,
    method: 'balance',
    args: [holderAddress.toScVal()],
  });
  return {
    amount: scValToNative(simulated.value) as bigint,
    authorized: true,
    ledger: simulated.ledger,
    liveUntilLedger: null,
  };
}
