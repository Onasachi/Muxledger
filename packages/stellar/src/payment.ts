/**
 * Payer side: builds a payment that any Soroban-capable wallet can sign, including
 * wallets whose own send screen does not accept W... addresses yet.
 */
import {
  Account,
  Address,
  Keypair,
  Operation,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import type { RpcClient } from './rpc.js';
import {
  type ContractCall,
  hostFunction,
  parseSimulation,
  simulationTransaction,
} from './simulate.js';
import { transferCall } from './smart-account.js';
import { readSequence, withHeadroom } from './submit/direct.js';

export interface Payment {
  token: string;
  /** A `G...` account, which also pays the network fee. */
  from: string;
  /** Any of G, M, C or W. */
  to: string;
  amount: bigint;
}

/**
 * Builds an unsigned payment transaction, ready for a wallet to sign.
 *
 * @throws {SimulationError} if the token contract would refuse it
 */
export async function preparePayment(
  rpc: RpcClient,
  networkPassphrase: string,
  payment: Payment,
  options: { timeoutSeconds?: number; inclusionFee?: bigint } = {},
): Promise<string> {
  const call = transferCall(payment);
  const func = hostFunction(call);
  // The payer is the source of the transaction, so its signature is the authorization.
  const auth = [sourceAuthorization(call)];
  const draft = simulationTransaction(func, auth, networkPassphrase, payment.from);
  const simulation = parseSimulation(await rpc.simulateTransaction(draft.toXdr(), 'enforce'));
  const sequence = await readSequence(rpc, Keypair.fromPublicKey(payment.from));
  return new TransactionBuilder(new Account(payment.from, sequence), {
    fee: (options.inclusionFee ?? 10_000n).toString(),
    networkPassphrase,
    sorobanData: withHeadroom(simulation),
  })
    .addOperation(Operation.invokeHostFunction({ func, auth }))
    .setTimeout(options.timeoutSeconds ?? 300)
    .build()
    .toXdr();
}

/**
 * Reads the payment out of a transaction, or null if it is anything other than exactly
 * one token transfer. Use it before relaying a transaction that came from a browser.
 */
export function readPayment(transactionXdr: string): Payment | null {
  try {
    const envelope = xdr.TransactionEnvelope.fromXdr(transactionXdr, 'base64');
    if (envelope.type !== 'envelopeTypeTx') return null;
    const { operations } = envelope.v1.tx;
    const body = operations[0]?.body;
    if (operations.length !== 1 || body?.type !== 'invokeHostFunction') return null;
    const { hostFunction: func } = body.invokeHostFunctionOp;
    if (func.type !== 'hostFunctionTypeInvokeContract') return null;
    const { contractAddress, functionName, args } = func.invokeContract;
    if (functionName.toString() !== 'transfer' || args.length !== 3) return null;
    const [from, to, amount] = args as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
    if (amount.type !== 'scvI128') return null;
    return {
      token: Address.fromScAddress(contractAddress).toString(),
      from: Address.fromScVal(from).toString(),
      to: Address.fromScVal(to).toString(),
      amount: scValToNative(amount) as bigint,
    };
  } catch {
    return null;
  }
}

function sourceAuthorization(call: ContractCall): xdr.SorobanAuthorizationEntry {
  const func = hostFunction(call);
  if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unreachable');
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        func.invokeContract,
      ),
      subInvocations: [],
    }),
  });
}
