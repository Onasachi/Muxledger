import { RpcError, RpcTransportError } from './errors.js';

export interface RetryOptions {
  /** Total attempts, including the first. */
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  signal?: AbortSignal | undefined;
  isRetryable?: (error: unknown) => boolean;
}

/** JSON-RPC codes that mean "try again", not "this request is wrong". */
const RETRYABLE_CODES = new Set([
  -32603, // internal error
  -32001, // request exceeded its processing limit
  -32004, // preflight queue full
  -32098, // method queue or response memory full
  // Not in the standard, but how providers say that there were too many requests.
  -32005,
  -32029,
  429,
]);

export function isTransient(error: unknown): boolean {
  if (error instanceof RpcTransportError) return !error.final;
  return error instanceof RpcError && RETRYABLE_CODES.has(error.code);
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const { attempts = 4, baseMs = 250, maxMs = 5_000, signal, isRetryable = isTransient } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts || signal?.aborted || !isRetryable(error)) throw error;
      // Full jitter: spreads out clients that failed at the same moment.
      const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      await sleep(Math.random() * ceiling, signal);
    }
  }
}

/** Resolves after `ms`, or rejects with the abort reason. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * A sleep that can be cut short. Cleans up after itself whichever way it ends, and
 * remembers a ring that arrives while nobody is waiting.
 */
export class Alarm {
  #rung = false;
  #wake: (() => void) | null = null;

  ring(): void {
    this.#rung = true;
    this.#wake?.();
  }

  /** Resolves after `ms`, when rung, or when aborted, whichever comes first. */
  wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        this.#wake = null;
        this.#rung = false;
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
      this.#wake = done;
      if (this.#rung || signal?.aborted) done();
    });
  }
}
