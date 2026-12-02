import { createServer, type Server } from 'node:http';
import type { Database } from '@muxledger/core';
import { Counter, collectDefaultMetrics, Gauge, Registry } from 'prom-client';

/** Prometheus metrics. The ones to alert on are marked. */
export class Metrics {
  readonly registry = new Registry();

  /** ALERT when it grows: deposits are not being credited. */
  readonly ingestLag = this.#gauge('ingest_lag_ledgers', 'Ledgers behind the chain', ['tenant']);
  readonly ingestLedger = this.#gauge('ingest_ledger', 'Last fully processed ledger', ['tenant']);
  readonly ingestErrors = this.#counter('ingest_errors_total', 'Failed polls', ['tenant', 'error']);
  readonly bookings = this.#counter('bookings_total', 'Chain events booked', ['tenant', 'booking']);
  readonly submissions = this.#counter('withdrawal_outcomes_total', 'Payout outcomes', ['outcome']);
  readonly deliveries = this.#counter('webhook_deliveries_total', 'Webhook tries', ['outcome']);
  /** ALERT when not zero. (Totals can be the same, and events not.) */
  readonly mismatch = this.#gauge('reconciliation_mismatch', '1 if books and chain disagree', [
    'tenant',
    'asset',
  ]);
  readonly difference = this.#gauge(
    'reconciliation_difference',
    'On-chain balance minus books, in smallest units',
    ['tenant', 'asset'],
  );
  readonly reconciledAt = this.#gauge(
    'reconciliation_timestamp_seconds',
    'When an asset was last reconciled',
    ['tenant', 'asset'],
  );

  /** @param services what runs here: the dispatcher alone may not read anything else */
  constructor(db?: Database, services: readonly string[] = []) {
    collectDefaultMetrics({ register: this.registry });
    if (!db) return;
    // Onboarding can read none of it.
    if (services.length > 0 && services.every((s) => s === 'onboarding')) return;
    if (services.some((s) => s !== 'webhooks') || services.length === 0) this.#observe(db);
    this.#observeOutbox(db);
  }

  #gauge(name: string, help: string, labelNames: string[]): Gauge {
    return new Gauge({ name: `muxledger_${name}`, help, labelNames, registers: [this.registry] });
  }

  #counter(name: string, help: string, labelNames: string[]): Counter {
    return new Counter({ name: `muxledger_${name}`, help, labelNames, registers: [this.registry] });
  }

  /** A gauge that is read from the database on every scrape. */
  #query(db: Database, name: string, help: string, sql: string, labelNames: string[] = []): void {
    new Gauge({
      name: `muxledger_${name}`,
      help,
      labelNames,
      registers: [this.registry],
      async collect() {
        this.reset();
        const { rows } = await db.query<{ value: string }>(sql);
        for (const { value, ...labels } of rows) this.set(labels, Number(value));
      },
    });
  }

  #observe(db: Database): void {
    const query = (name: string, help: string, sql: string, labelNames: string[] = []) =>
      this.#query(db, name, help, sql, labelNames);
    // ALERT when it grows: the RPC is stuck, and says that it is not.
    query(
      'chain_tip_age_seconds',
      'Time since the latest ledger that the RPC knows of closed',
      `SELECT tenant_id AS tenant,
              EXTRACT(EPOCH FROM now() - COALESCE(latest_closed_at, advanced_at)) AS value
         FROM ingest_cursor WHERE stream = 'main'
          AND COALESCE(latest_closed_at, advanced_at) IS NOT NULL`,
      ['tenant'],
    );
    // ALERT when it grows: nobody is reading the chain.
    query(
      'ingest_poll_age_seconds',
      'Time since the chain was last read',
      `SELECT tenant_id AS tenant, EXTRACT(EPOCH FROM now() - polled_at) AS value
         FROM ingest_cursor WHERE stream = 'main' AND polled_at IS NOT NULL`,
      ['tenant'],
    );
    query(
      'withdrawals_open',
      'Payouts under way',
      `SELECT status, count(*) AS value FROM withdrawals
        WHERE status IN ('pending','submitted') GROUP BY status`,
      ['status'],
    );
    // ALERT when it grows: payouts are stuck.
    query(
      'withdrawal_oldest_open_seconds',
      'Age of the oldest payout under way',
      `SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0) AS value
         FROM withdrawals WHERE status IN ('pending','submitted')`,
    );
    // ALERT when not zero.
    query(
      'withdrawals_paused',
      'Whether payouts are paused',
      `SELECT id AS tenant, (withdrawals_paused_at IS NOT NULL)::int AS value FROM tenants`,
      ['tenant'],
    );
    query(
      'suspense_open',
      'Deposits waiting for assignment',
      `SELECT tenant_id AS tenant, count(*) AS value FROM chain_events
        WHERE status = 'suspense' GROUP BY tenant_id`,
      ['tenant'],
    );
  }

  #observeOutbox(db: Database): void {
    const query = (name: string, help: string, sql: string) => this.#query(db, name, help, sql);
    query(
      'outbox_pending',
      'Webhooks not delivered yet',
      // (Those of a business that has no webhook wait for it to have one.)
      `SELECT count(*) AS value FROM outbox o JOIN tenants t ON t.id = o.tenant_id
        WHERE o.delivered_at IS NULL AND o.failed_at IS NULL AND t.webhook_url IS NOT NULL`,
    );
    // ALERT when it grows.
    query(
      'outbox_failed',
      'Webhooks given up on',
      `SELECT count(*) AS value FROM outbox WHERE failed_at IS NOT NULL`,
    );
  }
}

export function serveMetrics(metrics: Metrics, host: string, port: number): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.url === '/metrics') {
      try {
        const body = await metrics.registry.metrics();
        response.writeHead(200, { 'content-type': metrics.registry.contentType }).end(body);
      } catch {
        response.writeHead(503).end();
      }
    } else if (request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    } else {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
