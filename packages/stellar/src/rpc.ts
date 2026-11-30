import { xdr } from '@stellar/stellar-sdk';
import { RpcError, RpcTransportError } from './errors.js';
import { type RetryOptions, withRetry } from './retry.js';

export interface RpcClientOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Longer answers are not read to their end. */
  maxBytes?: number;
  retry?: RetryOptions;
  fetch?: typeof fetch;
}

/** A page of events, all of them as long as they can be, is less than that. */
const MAX_BYTES = 32 * 1024 * 1024;
/** For those that have ledgers as they were. (Fewer are asked for when that is not enough.) */
export const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;

export interface RawEvent {
  id: string;
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  txHash: string;
  topic?: string[];
  value: string;
}

export interface GetEventsResult {
  events: RawEvent[] | null;
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
  /** Unix seconds, as a string. */
  latestLedgerCloseTime?: string;
}

/** Close time of a ledger, from Unix seconds. Null if the RPC does not say. */
export function closeTime(seconds: string | number | undefined): Date | null {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1_000) : null;
}

export interface RawLedger {
  sequence: number;
  headerXdr: string;
  metadataXdr: string;
}

export interface GetLedgersResult {
  ledgers: RawLedger[] | null;
  latestLedger: number;
  oldestLedger: number;
  cursor: string;
  latestLedgerCloseTime?: number | string;
}

export interface GetTransactionResult {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  latestLedger: number;
  latestLedgerCloseTime: string;
  oldestLedger: number;
  ledger?: number;
  envelopeXdr?: string;
  resultXdr?: string;
  resultMetaXdr?: string;
  diagnosticEventsXdr?: string[];
}

export interface SendTransactionResult {
  status: 'PENDING' | 'DUPLICATE' | 'TRY_AGAIN_LATER' | 'ERROR';
  hash: string;
  latestLedger: number;
  errorResultXdr?: string;
}

export interface SimulateResult {
  latestLedger: number;
  error?: string;
  transactionData?: string;
  minResourceFee?: string;
  results?: { xdr: string; auth?: string[] }[];
  restorePreamble?: { minResourceFee: string; transactionData: string };
}

export interface LedgerEntry {
  key: xdr.LedgerKey;
  data: xdr.LedgerEntryData;
  lastModifiedLedger: number | undefined;
  liveUntilLedger: number | undefined;
}

export interface TopicFilter {
  type?: 'contract';
  contractIds?: string[];
  topics?: string[][];
}

/**
 * A small JSON-RPC client.
 *
 * Used instead of the SDK's `rpc.Server` so that every call has a hard timeout,
 * "refused" ({@link RpcError}) and "unknown outcome" ({@link RpcTransportError})
 * are different types, and only calls that are safe to repeat are retried.
 */
export class RpcClient {
  readonly url: string;
  readonly #headers: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #retry: RetryOptions;
  readonly #fetch: typeof fetch;
  #id = 0;

  constructor(options: RpcClientOptions) {
    this.url = options.url;
    this.#headers = { 'content-type': 'application/json', ...options.headers };
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#maxBytes = options.maxBytes ?? MAX_BYTES;
    this.#retry = options.retry ?? {};
    this.#fetch = options.fetch ?? fetch;
  }

  /** One attempt, no retries. */
  async call<T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(this.url, {
        method: 'POST',
        headers: this.#headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#id, method, params }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      text = await textOf(response, this.#maxBytes);
    } catch (cause) {
      if (signal?.aborted) throw signal.reason;
      throw new RpcTransportError(method, cause instanceof Error ? cause.message : String(cause), {
        cause,
        final: cause instanceof TooLong,
      });
    }

    let body: { result?: T; error?: { code: number; message: string; data?: unknown } };
    try {
      body = JSON.parse(text);
    } catch (cause) {
      throw new RpcTransportError(method, `HTTP ${response.status}, not JSON`, {
        cause,
        status: response.status,
      });
    }
    if (body?.error) {
      throw new RpcError(method, body.error.code, body.error.message, body.error.data);
    }
    if (!response.ok || body?.result === undefined) {
      throw new RpcTransportError(method, `HTTP ${response.status}`, { status: response.status });
    }
    return body.result;
  }

  /** For calls that do not change anything. */
  #read<T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
    return withRetry(() => this.call<T>(method, params, signal), { ...this.#retry, signal });
  }

  getHealth(signal?: AbortSignal): Promise<{
    status: string;
    latestLedger: number;
    oldestLedger: number;
    ledgerRetentionWindow: number;
    latestLedgerCloseTime?: string;
  }> {
    return this.#read('getHealth', undefined, signal);
  }

  async getNetwork(signal?: AbortSignal): Promise<{ passphrase: string; protocolVersion: number }> {
    const r = await this.#read<{ passphrase: string; protocolVersion: number | string }>(
      'getNetwork',
      undefined,
      signal,
    );
    return { passphrase: r.passphrase, protocolVersion: Number(r.protocolVersion) };
  }

  async getLatestLedger(signal?: AbortSignal): Promise<number> {
    return (await this.getHealth(signal)).latestLedger;
  }

  getEvents(
    params: {
      filters: TopicFilter[];
      startLedger?: number;
      pagination: { cursor?: string; limit: number };
    },
    signal?: AbortSignal,
  ): Promise<GetEventsResult> {
    return this.#read('getEvents', params, signal);
  }

  getLedgers(startLedger: number, limit: number, signal?: AbortSignal): Promise<GetLedgersResult> {
    return this.#read('getLedgers', { startLedger, pagination: { limit } }, signal);
  }

  getTransaction(hash: string, signal?: AbortSignal): Promise<GetTransactionResult> {
    return this.#read('getTransaction', { hash }, signal);
  }

  async getLedgerEntries(
    keys: xdr.LedgerKey[],
  ): Promise<{ entries: LedgerEntry[]; latestLedger: number }> {
    const result = await this.#read<{
      entries:
        | {
            key: string;
            xdr: string;
            lastModifiedLedgerSeq?: number;
            liveUntilLedgerSeq?: number;
          }[]
        | null;
      latestLedger: number;
    }>('getLedgerEntries', { keys: keys.map((k) => k.toXdr('base64')) });
    return {
      latestLedger: result.latestLedger,
      entries: (result.entries ?? []).map((e) => ({
        key: xdr.LedgerKey.fromXdr(e.key, 'base64'),
        data: xdr.LedgerEntryData.fromXdr(e.xdr, 'base64'),
        lastModifiedLedger: e.lastModifiedLedgerSeq,
        liveUntilLedger: e.liveUntilLedgerSeq,
      })),
    };
  }

  /**
   * Simulation never changes the ledger, so it is safe to retry. Note that in
   * `enforce` mode it hands any signature in the transaction to the RPC operator.
   */
  simulateTransaction(
    transaction: string,
    authMode?: 'enforce' | 'record' | 'record_allow_nonroot',
  ): Promise<SimulateResult> {
    return this.#read('simulateTransaction', {
      transaction,
      ...(authMode && { authMode }),
      // Ask for CAP-71 address-bound credentials.
      useUpgradedAuth: true,
    });
  }

  /**
   * Safe to repeat: the same envelope has the same hash and can be applied at most
   * once, so a retry after an unknown outcome yields `DUPLICATE` at worst. (Or a refusal, by
   * another node, of what the first one has taken.)
   */
  sendTransaction(transaction: string): Promise<SendTransactionResult> {
    return this.#read('sendTransaction', { transaction });
  }
}

class TooLong extends Error {}

async function textOf(response: Response, most: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > most) {
      reader.cancel().catch(() => {});
      throw new TooLong(`the answer is longer than ${most} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
}
