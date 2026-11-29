import type { xdr } from '@stellar/stellar-sdk';
import type { SubmitHooks, SubmitOutcome, Submitter } from './types.js';

export interface RelayerSubmitterOptions {
  /** Base URL of the Relayer, or of the managed Channels service. */
  baseUrl: string;
  apiKey: string;
  /** Channels plugin ID on a self-hosted Relayer. Omit for the managed service. */
  pluginId?: string;
  /** Payouts in flight at once. More than there are channel accounts is pointless. */
  concurrency?: number;
  /** Should outlast the plugin's own limit, 30 seconds by default. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface ChannelsResponse {
  success?: boolean;
  data?: {
    transactionId?: string | null;
    hash?: string | null;
    code?: string;
  } | null;
  error?: string | null;
}

/** Plugin errors that say nothing about the call: worth another try. */
const UNAVAILABLE = new Set([
  'POOL_CAPACITY',
  'NO_CHANNELS_CONFIGURED',
  'RELAYER_UNAVAILABLE',
  'FAILED_TO_GET_SEQUENCE',
  'ACCOUNT_NOT_FOUND',
  'SIMULATION_NETWORK_ERROR',
  'SIMULATION_RPC_FAILURE',
  'SIMULATION_INVALID_RESPONSE',
  'CONFIG_MISSING',
  'CONFIG_INVALID',
  'FEE_LIMIT_EXCEEDED',
  'LOCKED_CONFLICT',
  'INVALID_SIGNATURE',
  // Nothing is wrong with the payout. It needs a fresh signature.
  'AUTH_EXPIRY_TOO_SHORT',
]);

/** Plugin errors raised after the transaction may already have been sent. */
const UNKNOWN = new Set(['WAIT_TIMEOUT', 'ONCHAIN_FAILED']);

/**
 * Submits through OpenZeppelin Relayer (Channels plugin 0.21 or later, the first
 * with Protocol 30 XDR). The Relayer picks the source account, pays the fees and
 * manages sequence numbers.
 */
export class RelayerSubmitter implements Submitter {
  readonly name = 'relayer';
  readonly concurrency: number;
  readonly #url: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: RelayerSubmitterOptions) {
    const base = options.baseUrl.replace(/\/+$/, '');
    this.#url = options.pluginId
      ? `${base}/api/v1/plugins/${encodeURIComponent(options.pluginId)}/call`
      : `${base}/`;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? 45_000;
    this.#fetch = options.fetch ?? fetch;
    this.concurrency = options.concurrency ?? 8;
  }

  async submit(
    func: xdr.HostFunction,
    auth: xdr.SorobanAuthorizationEntry,
    hooks: SubmitHooks = {},
  ): Promise<SubmitOutcome> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    let response: Response;
    let body: ChannelsResponse;
    try {
      response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.#apiKey}`,
          'x-api-key': this.#apiKey,
        },
        // Without `skipWait`. Not because its answer is needed (confirmation comes from
        // the ledger), but because the plugin cannot tell when a transaction it does not
        // wait for is final, and keeps its channel account locked for about a minute.
        body: JSON.stringify({
          params: { func: func.toXdr('base64'), auth: [auth.toXdr('base64')] },
        }),
        signal: hooks.signal ? AbortSignal.any([hooks.signal, timeout]) : timeout,
      });
      body = (await response.json()) as ChannelsResponse;
    } catch (error) {
      if (hooks.signal?.aborted) throw hooks.signal.reason;
      const reason = error instanceof Error ? error.message : String(error);
      return { status: 'unknown', txHash: null, reason: `relayer: ${reason}` };
    }

    if (body.success) {
      return {
        status: 'accepted',
        txHash: body.data?.hash ?? null,
        reference: body.data?.transactionId ?? null,
      };
    }
    const code = body.data?.code;
    const reason = body.error ?? `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      return { status: 'unavailable', reason: `relayer: ${reason}` };
    }
    if (!code || UNKNOWN.has(code)) {
      return { status: 'unknown', txHash: null, reason: `relayer: ${reason}` };
    }
    if (UNAVAILABLE.has(code)) return { status: 'unavailable', reason: `relayer: ${code}` };
    return { status: 'rejected', code: code.toLowerCase(), reason };
  }
}
