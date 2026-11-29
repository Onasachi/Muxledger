import {
  Account,
  Address,
  Operation,
  StrKey,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import type { RpcClient, SimulateResult } from './rpc.js';

/** A valid account address that needs no existence: simulation does not load it. */
const NOBODY = StrKey.encodeEd25519PublicKey(new Uint8Array(32));

export interface ContractCall {
  contract: string;
  method: string;
  args: xdr.ScVal[];
}

/** Simulation ran and the contract refused. Deterministic: do not retry. */
export class SimulationError extends Error {
  override readonly name = 'SimulationError';
  /** The contract error code, when the refusal was a contract error. */
  readonly contractError: number | null;

  constructor(readonly detail: string) {
    super(firstLine(detail));
    const match = /Error\(Contract, #(\d+)\)/.exec(detail);
    this.contractError = match ? Number(match[1]) : null;
  }
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0]!.slice(0, 300);
}

export function hostFunction({ contract, method, args }: ContractCall): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(contract).toScAddress(),
      functionName: method,
      args,
    }),
  );
}

/** A throwaway, unsigned transaction to simulate with. */
export function simulationTransaction(
  func: xdr.HostFunction,
  auth: xdr.SorobanAuthorizationEntry[],
  networkPassphrase: string,
  source = NOBODY,
): Transaction {
  return new TransactionBuilder(new Account(source, '0'), { fee: '100', networkPassphrase })
    .addOperation(Operation.invokeHostFunction({ func, auth }))
    .setTimeout(0)
    .build();
}

export interface Simulation {
  ledger: number;
  value: xdr.ScVal;
  auth: xdr.SorobanAuthorizationEntry[];
  transactionData: xdr.SorobanTransactionData;
  minResourceFee: bigint;
}

export function parseSimulation(result: SimulateResult): Simulation {
  if (result.error !== undefined) throw new SimulationError(result.error);
  const first = result.results?.[0];
  if (!first) throw new Error('simulation returned no result');
  return {
    ...parseResources(result),
    ledger: result.latestLedger,
    value: xdr.ScVal.fromXdr(first.xdr, 'base64'),
    auth: (first.auth ?? []).map((a) => xdr.SorobanAuthorizationEntry.fromXdr(a, 'base64')),
  };
}

/** What a transaction needs to declare. Some operations have nothing else to report. */
export function parseResources(
  result: SimulateResult,
): Pick<Simulation, 'transactionData' | 'minResourceFee'> {
  if (result.error !== undefined) throw new SimulationError(result.error);
  if (!result.transactionData) throw new Error('simulation returned no result');
  return {
    transactionData: xdr.SorobanTransactionData.fromXdr(result.transactionData, 'base64'),
    minResourceFee: BigInt(result.minResourceFee ?? '0'),
  };
}

/** Simulates a call without releasing any signature. */
export async function simulateCall(
  rpc: RpcClient,
  networkPassphrase: string,
  call: ContractCall,
  auth: xdr.SorobanAuthorizationEntry[] = [],
): Promise<Simulation> {
  const tx = simulationTransaction(hostFunction(call), auth, networkPassphrase);
  return parseSimulation(
    await rpc.simulateTransaction(tx.toXdr(), auth.length > 0 ? 'enforce' : 'record'),
  );
}

/** Calls a read-only contract function. */
export async function simulateRead(
  rpc: RpcClient,
  networkPassphrase: string,
  call: ContractCall,
): Promise<{ value: xdr.ScVal; ledger: number }> {
  const { value, ledger } = await simulateCall(rpc, networkPassphrase, call);
  return { value, ledger };
}
