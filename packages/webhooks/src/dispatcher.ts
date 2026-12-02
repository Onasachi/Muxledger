import {
  type Database,
  leaseOutbox,
  markAttemptFailed,
  markDelivered,
  type OutboxItem,
  type SecretBox,
  webhookSecrets,
} from '@muxledger/core';
import { Alarm } from '@muxledger/stellar';
import { checkWebhookUrl, postJson, type WebhookPolicy } from './http.js';
import { SIGNATURE_HEADER, signWebhook } from './signature.js';

export interface Logger {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
  error(data: object, message: string): void;
}

export interface WebhookDispatcherOptions {
  db: Database;
  box: SecretBox;
  logger: Logger;
  policy?: WebhookPolicy;
  timeoutMs?: number;
  /** Deliveries under way at once, in total and to one tenant. */
  concurrency?: number;
  concurrencyPerTenant?: number;
  /** Give up this long after the first try. */
  retryWindowMs?: number;
  pollMs?: number;
  onDelivery?: (outcome: 'delivered' | 'retry' | 'gave_up') => void;
}

const FIRST_RETRY_S = 5;
const MAX_RETRY_S = 3_600;

/** Seconds until the next try, or null to give up. Exponential, with jitter. */
export function retryDelay(
  attempts: number,
  elapsedMs: number,
  windowMs: number,
  random = Math.random(),
): number | null {
  const ceiling = Math.min(MAX_RETRY_S, FIRST_RETRY_S * 2 ** Math.min(attempts - 1, 20));
  const delay = ceiling * (0.5 + random / 2);
  return elapsedMs + delay * 1_000 > windowMs ? null : delay;
}

/** Delivers queued webhooks, at least once each. */
export class WebhookDispatcher {
  readonly #o: WebhookDispatcherOptions;
  readonly #timeoutMs: number;
  readonly #concurrency: number;
  readonly #perTenant: number;

  constructor(options: WebhookDispatcherOptions) {
    this.#o = options;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#concurrency = options.concurrency ?? 64;
    this.#perTenant = options.concurrencyPerTenant ?? 16;
  }

  /** Keeps up to `concurrency` deliveries under way until aborted. */
  async run(signal: AbortSignal): Promise<void> {
    const alarm = new Alarm();
    this.#o.db.listen('muxledger_outbox', () => alarm.ring(), signal);
    const running = new Set<Promise<void>>();
    while (!signal.aborted) {
      const free = this.#concurrency - running.size;
      const leased = free > 0 ? await this.#lease(free) : [];
      for (const item of leased) {
        // One slow endpoint must not hold up the others.
        const task = this.#guarded(item).finally(() => {
          running.delete(task);
          alarm.ring();
        });
        running.add(task);
      }
      if (leased.length === 0) await alarm.wait(this.#o.pollMs ?? 2_000, signal);
    }
    await Promise.all(running);
  }

  /** Delivers what is due and waits for it. Returns how many deliveries were tried. */
  async dispatchOnce(): Promise<number> {
    const items = await this.#lease(this.#concurrency);
    await Promise.all(items.map((item) => this.#guarded(item)));
    return items.length;
  }

  async #lease(limit: number): Promise<OutboxItem[]> {
    try {
      return await leaseOutbox(this.#o.db, {
        limit,
        perTenant: this.#perTenant,
        leaseSeconds: Math.ceil(this.#timeoutMs / 1_000) + 30,
      });
    } catch (error) {
      this.#o.logger.error({ err: error }, 'cannot lease webhooks');
      return [];
    }
  }

  async #guarded(item: OutboxItem): Promise<void> {
    try {
      await this.#deliver(item);
    } catch (error) {
      // The database is in trouble. The lease runs out and the event is tried again.
      this.#o.logger.error({ err: error, event: item.event.id }, 'webhook outcome not recorded');
    }
  }

  async #deliver(item: OutboxItem): Promise<void> {
    const { db, box, policy, logger } = this.#o;
    let status: number | null = null;
    let problem: string;
    try {
      const { url, secrets } = await webhookSecrets(db, box, item.tenantId);
      if (!url || secrets.length === 0) throw new Error('webhook is not configured');
      const body = JSON.stringify(item.event);
      status = await postJson(checkWebhookUrl(url, policy), {
        body,
        policy,
        timeoutMs: this.#timeoutMs,
        headers: {
          'user-agent': 'MuxLedger-Webhooks/1',
          // Fresh per try, so receivers can enforce a narrow tolerance.
          [SIGNATURE_HEADER]: signWebhook(body, secrets, Math.floor(Date.now() / 1_000)),
        },
      });
      if (status >= 200 && status < 300) {
        await markDelivered(db, item.id, status);
        this.#o.onDelivery?.('delivered');
        return;
      }
      problem = `HTTP ${status}`;
    } catch (error) {
      problem = error instanceof Error ? error.message || error.name : String(error);
    }

    const elapsed = item.firstTryAt ? Date.now() - item.firstTryAt.getTime() : 0;
    const retryInSeconds = retryDelay(
      item.attempts,
      elapsed,
      this.#o.retryWindowMs ?? 24 * 3_600_000,
    );
    await markAttemptFailed(db, item.id, { status, error: problem, retryInSeconds });
    const log = { event: item.event.id, type: item.event.type, attempts: item.attempts, problem };
    if (retryInSeconds === null) logger.error(log, 'webhook given up');
    else logger.warn(log, 'webhook will be retried');
    this.#o.onDelivery?.(retryInSeconds === null ? 'gave_up' : 'retry');
  }
}
