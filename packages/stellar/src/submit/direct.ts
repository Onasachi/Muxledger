import {
  Account,
  type Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { isTransient, sleep } from '../retry.js';
import type { RpcClient } from '../rpc.js';
import {
  parseSimulation,
  type Simulation,
  SimulationError,
  simulationTransaction,
} from '../simulate.js';
import type { SubmitHooks, SubmitOutcome, Submitter } from './types.js';

/**
 * Runs `fn` while holding a lock, or returns null if someone else holds it.
 * Deployments with several processes must use a lock they share.
 */
export type TryLock = <T>(key: string, fn: () => Promise<T>) => Promise<T | null>;

export interface DirectSubmitterOptions {
  rpc: RpcClient;
  networkPassphrase: string;
  /**
   * Funded accounts that pay the fees. The network accepts one pending transaction
   * per source account, so each adds one payout per ledger of throughput.
   */
  sources: Keypair[];
  tryLock?: TryLock;
  /** Inclusion fee in stroops, on top of the resource fee. */
  inclusionFee?: bigint;
  /** Seconds until an unincluded transaction becomes invalid. */
  timeoutSeconds?: number;
  pollMs?: number;
}

/** Submits from plain source accounts. */
export class DirectSubmitter implements Submitter {
  readonly name = 'direct';
  readonly concurrency: number;
  readonly #rpc: RpcClient;
  readonly #passphrase: string;
  readonly #sources: Keypair[];
  readonly #tryLock: TryLock;
  readonly #inclusionFee: bigint;
  readonly #timeoutSeconds: number;
  readonly #pollMs: number;
  #next = 0;

  constructor(options: DirectSubmitterOptions) {
    if (options.sources.length === 0) throw new Error('at least one source account is required');
    this.#rpc = options.rpc;
    this.#passphrase = options.networkPassphrase;
    this.#sources = options.sources;
    this.#tryLock = options.tryLock ?? inProcessLock();
    this.#inclusionFee = options.inclusionFee ?? 10_000n;
    this.#timeoutSeconds = options.timeoutSeconds ?? 60;
    this.#pollMs = options.pollMs ?? 1_000;
    this.concurrency = options.sources.length;
  }

  async submit(
    func: xdr.HostFunction,
    auth: xdr.SorobanAuthorizationEntry,
    hooks: SubmitHooks = {},
  ): Promise<SubmitOutcome> {
    const start = this.#next++;
    for (let i = 0; i < this.#sources.length; i++) {
      const source = this.#sources[(start + i) % this.#sources.length]!;
      const outcome = await this.#tryLock(`source:${source.publicKey()}`, () =>
        this.#submitFrom(source, func, auth, hooks),
      );
      if (outcome) return outcome;
    }
    return { status: 'unavailable', reason: 'all source accounts are busy' };
  }

  async #submitFrom(
    source: Keypair,
    func: xdr.HostFunction,
    auth: xdr.SorobanAuthorizationEntry,
    hooks: SubmitHooks,
  ): Promise<SubmitOutcome> {
    let simulation: Simulation;
    let sequence: string;
    try {
      const draft = simulationTransaction(func, [auth], this.#passphrase, source.publicKey());
      simulation = parseSimulation(await this.#rpc.simulateTransaction(draft.toXdr(), 'enforce'));
      sequence = await readSequence(this.#rpc, source);
    } catch (error) {
      if (error instanceof SimulationError) {
        return { status: 'rejected', code: 'simulation_failed', reason: error.message };
      }
      return { status: 'unavailable', reason: messageOf(error) };
    }

    const tx = new TransactionBuilder(new Account(source.publicKey(), sequence), {
      // `build()` adds the resource fee declared in `sorobanData` by itself.
      fee: this.#inclusionFee.toString(),
      networkPassphrase: this.#passphrase,
      sorobanData: withHeadroom(simulation),
    })
      .addOperation(Operation.invokeHostFunction({ func, auth: [auth] }))
      .setTimeout(this.#timeoutSeconds)
      .build();
    tx.sign(source);
    const txHash = Buffer.from(tx.hash()).toString('hex');

    // Persist the hash before the transaction can exist anywhere else.
    await hooks.onSigned?.(txHash);

    try {
      const sent = await this.#rpc.sendTransaction(tx.toXdr());
      if (sent.status === 'TRY_AGAIN_LATER') {
        return { status: 'unavailable', reason: 'network asked to try again later' };
      }
      if (sent.status === 'ERROR') return explainSendError(sent.errorResultXdr);
    } catch (error) {
      // A refusal that another try would only repeat. Everything else, an overloaded node
      // included, falls through: it may have been received. Wait it out below.
      if (!isTransient(error)) {
        return { status: 'rejected', code: 'send_failed', reason: messageOf(error) };
      }
    }

    const included = await this.#waitUntilResolved(txHash, hooks.signal);
    return included
      ? { status: 'accepted', txHash, reference: null }
      : { status: 'unknown', txHash, reason: 'not included before the transaction timed out' };
  }

  /** Keeps the source account reserved until its sequence number is settled. */
  async #waitUntilResolved(txHash: string, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + (this.#timeoutSeconds + 10) * 1_000;
    while (Date.now() < deadline) {
      try {
        const { status } = await this.#rpc.getTransaction(txHash, signal);
        if (status !== 'NOT_FOUND') return true;
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      await sleep(this.#pollMs, signal);
    }
    return false;
  }
}

/**
 * Pads the simulated resources.
 *
 * Between simulation and inclusion another payout may grow the policy's usage
 * record by a bucket. Without headroom that alone would make this one fail.
 */
export function withHeadroom(
  simulation: Pick<Simulation, 'transactionData'>,
): xdr.SorobanTransactionData {
  const { resources, resourceFee } = simulation.transactionData;
  return new SorobanDataBuilder(simulation.transactionData)
    .setResources(
      Math.ceil(resources.instructions * 1.15),
      resources.diskReadBytes + 2_048,
      resources.writeBytes + 2_048,
    )
    .setResourceFee(((resourceFee * 130n) / 100n + 10_000n).toString())
    .build();
}

export async function readSequence(rpc: RpcClient, account: Keypair): Promise<string> {
  const { entries } = await rpc.getLedgerEntries([
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() })),
  ]);
  const data = entries[0]?.data;
  if (data?.type !== 'account') {
    throw new Error(`source account ${account.publicKey()} does not exist`);
  }
  return data.account.seqNum.toString();
}

function explainSendError(errorResultXdr: string | undefined): SubmitOutcome {
  const code = errorResultXdr
    ? xdr.TransactionResult.fromXdr(errorResultXdr, 'base64').result.type
    : 'unknown';
  // All of these concern the fee-paying transaction, not the authorized call in it.
  return { status: 'unavailable', reason: `network refused the transaction: ${code}` };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inProcessLock(): TryLock {
  const held = new Set<string>();
  return async (key, fn) => {
    if (held.has(key)) return null;
    held.add(key);
    try {
      return await fn();
    } finally {
      held.delete(key);
    }
  };
}
