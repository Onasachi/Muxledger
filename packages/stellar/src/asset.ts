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
}

export async function readContractInstance(
  rpc: RpcClient,
  contractId: string,
): Promise<ContractInstanceInfo> {
  const { entries } = await rpc.getLedgerEntries([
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
    return { exists: false, isStellarAsset: false, wasmHash: null };
  }
  const { executable } = data.contractData.val.instance;
  return {
    exists: true,
    isStellarAsset: executable.type === 'contractExecutableStellarAsset',
    wasmHash: executable.type === 'contractExecutableWasm' ? executable.wasmHash.toString() : null,
  };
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
