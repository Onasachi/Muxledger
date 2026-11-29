import type { xdr } from '@stellar/stellar-sdk';

/**
 * Result of handing an authorized call to the network.
 *
 * None of these say whether the payout *happened*. That is decided only by the
 * chain: an event spending the entry's nonce means it did, and the entry expiring
 * without one means it never will.
 */
export type SubmitOutcome =
  /** Handed over. */
  | { status: 'accepted'; txHash: string | null; reference: string | null }
  /** Not handed over, for reasons that have nothing to do with this call. */
  | { status: 'unavailable'; reason: string }
  /** Not handed over: the call itself would fail right now. */
  | { status: 'rejected'; code: string; reason: string }
  /** May or may not have been handed over. */
  | { status: 'unknown'; reason: string; txHash: string | null };

export interface SubmitHooks {
  /** Called with the transaction hash before anything is sent. */
  onSigned?(txHash: string): Promise<void>;
  signal?: AbortSignal;
}

export interface Submitter {
  readonly name: string;
  /** Number of submissions that can be in flight at once. */
  readonly concurrency: number;
  submit(
    func: xdr.HostFunction,
    auth: xdr.SorobanAuthorizationEntry,
    hooks?: SubmitHooks,
  ): Promise<SubmitOutcome>;
}
