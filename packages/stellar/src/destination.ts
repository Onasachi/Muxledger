import { Keypair, xdr } from '@stellar/stellar-sdk';
import { parseAddress } from './address.js';
import { readContractInstance } from './asset.js';
import type { RpcClient } from './rpc.js';
import { SimulationError, simulateRead } from './simulate.js';

export type DestinationProblem =
  /** Nothing lives at this contract address on this network. */
  | 'contract_not_found'
  /** The account asks for a memo (SEP-29), and a contract call cannot carry one. */
  | 'memo_required';

/**
 * Ways to lose a payment that a token contract does not mind.
 *
 * It credits any contract address, even one that nobody will ever control: typically an
 * address of another network. And it pays an exchange's shared account without saying
 * whose money it is. An `M...` address says it, so that is fine.
 */
export async function checkDestination(
  rpc: RpcClient,
  destination: string,
  networkPassphrase: string,
): Promise<DestinationProblem | null> {
  const { kind, base } = parseAddress(destination);
  switch (kind) {
    case 'contract':
    case 'muxedContract':
      return (await contractExists(rpc, base, networkPassphrase)) ? null : 'contract_not_found';
    case 'account':
      return (await requiresMemo(rpc, base)) ? 'memo_required' : null;
    case 'muxedAccount':
      return null;
  }
}

async function contractExists(
  rpc: RpcClient,
  contract: string,
  networkPassphrase: string,
): Promise<boolean> {
  if ((await readContractInstance(rpc, contract)).exists) return true;
  // An archived contract looks absent, but is brought back when called. So call it.
  try {
    await simulateRead(rpc, networkPassphrase, { contract, method: 'muxledger_probe', args: [] });
    return true;
  } catch (error) {
    if (!(error instanceof SimulationError)) throw error;
    return !/Error\(Storage, MissingValue\)/.test(error.detail);
  }
}

/** SEP-29: the account entry `config.memo_required` is `1`. */
async function requiresMemo(rpc: RpcClient, account: string): Promise<boolean> {
  const { entries } = await rpc.getLedgerEntries([
    xdr.LedgerKey.data(
      new xdr.LedgerKeyData({
        accountId: Keypair.fromPublicKey(account).xdrAccountId(),
        dataName: 'config.memo_required',
      }),
    ),
  ]);
  const data = entries[0]?.data;
  // In hex, as the SDK presents opaque values.
  return data?.type === 'data' && data.data.dataValue.toString() === '31';
}
