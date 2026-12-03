import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createApiKey,
  createAsset,
  createTenant,
  Database,
  getTenant,
  ROLES,
  resumeWithdrawals,
  SecretBox,
  setWebhook,
  type Tenant,
} from '@muxledger/core';
import { MuxLedger, verifyWebhook, type WebhookEvent } from '@muxledger/sdk';
import { type Ed25519Signer, LocalSigner, readTokenBalance, sleep } from '@muxledger/stellar';
import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import pino from 'pino';
import type { Config } from '../../apps/muxledger/src/config.js';
import { Metrics } from '../../apps/muxledger/src/metrics.js';
import { runServices, type ServiceName } from '../../apps/muxledger/src/services.js';
import { Chain, type TestAsset, type TestPool } from './chain.js';
import { asRole, createDatabase, MIGRATIONS } from './db.js';

/** An RPC proxy that can be told to misbehave. */
export class ChaosRpc {
  readonly #server: Server;
  readonly #upstream: string;
  url = '';
  /** Refuse everything. */
  down = false;
  /** Forward the next N sendTransaction calls, but lose their answers. */
  loseSendResponses = 0;
  /** Pretend that events before this ledger have left the window. */
  oldestLedger = 0;
  /** Answer getEvents with the same page again this many times. */
  repeatPages = 0;
  /** Tell the next N transfers to this address twice, the second time as another transaction. */
  inventDeposits: { to: string; count: number } | null = null;
  /** Answer the next N simulations of a transfer with an error of the host. */
  failTransferSimulations = 0;
  /** Silently leave transfers from these addresses out of getEvents. */
  loseTransfersFrom: string[] = [];
  /** Say that deposits for one ID were for another. */
  swapIds: { from: string; to: string } | null = null;
  readonly calls = new Map<string, number>();
  #lastPage: string | undefined;

  constructor(upstream: string) {
    this.#upstream = upstream;
    this.#server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      if (this.down) return void response.writeHead(503).end('down');
      const call = JSON.parse(body) as {
        method: string;
        params?: { pagination?: { cursor?: string }; transaction?: string };
      };
      this.calls.set(call.method, (this.calls.get(call.method) ?? 0) + 1);

      if (call.method === 'getEvents') {
        const cursor = call.params?.pagination?.cursor;
        const ledger = cursor
          ? Number(BigInt(cursor.split('-')[0]!) >> 32n)
          : Number.MAX_SAFE_INTEGER;
        if (ledger < this.oldestLedger) {
          return void response.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              error: {
                code: -32600,
                message: `startLedger must be within the ledger range: ${this.oldestLedger} - 999999999`,
              },
            }),
          );
        }
        if (this.repeatPages > 0 && this.#lastPage) {
          this.repeatPages -= 1;
          return void response.end(this.#lastPage);
        }
      }
      if (
        call.method === 'simulateTransaction' &&
        this.failTransferSimulations > 0 &&
        Buffer.from(call.params!.transaction!, 'base64').includes('transfer')
      ) {
        this.failTransferSimulations -= 1;
        return void response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)' },
          }),
        );
      }
      const upstreamResponse = await fetch(this.#upstream, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      let text = await upstreamResponse.text();
      if (call.method === 'getEvents' && this.inventDeposits) {
        const invent = this.inventDeposits;
        const to = new Address(invent.to).toScVal().toXdr('base64');
        const answer = JSON.parse(text) as {
          result?: { events: { id: string; topic: string[]; txHash: string }[] };
        };
        for (const event of answer.result?.events ?? []) {
          if (event.topic[2] !== to || invent.count === 0) continue;
          invent.count -= 1;
          answer.result!.events.push({
            ...event,
            id: event.id.replace(/\d{4}$/, '9999'),
            txHash: randomBytes(32).toString('hex'),
          });
        }
        text = JSON.stringify(answer);
      }
      if (call.method === 'getEvents' && this.loseTransfersFrom.length > 0) {
        const from = this.loseTransfersFrom.map((a) => new Address(a).toScVal().toXdr('base64'));
        const answer = JSON.parse(text) as { result?: { events: { topic: string[] }[] } };
        if (answer.result) {
          answer.result.events = answer.result.events.filter((e) => !from.includes(e.topic[1]!));
        }
        text = JSON.stringify(answer);
      }
      if (call.method === 'getEvents' && this.swapIds) {
        const { from, to } = this.swapIds;
        const answer = JSON.parse(text) as { result?: { events: { value: string }[] } };
        for (const event of answer.result?.events ?? [])
          event.value = swapId(event.value, from, to);
        text = JSON.stringify(answer);
      }
      if (call.method === 'sendTransaction' && this.loseSendResponses > 0) {
        this.loseSendResponses -= 1;
        return void request.socket.destroy();
      }
      if (call.method === 'getEvents') this.#lastPage = text;
      response.writeHead(upstreamResponse.status, { 'content-type': 'application/json' }).end(text);
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

function swapId(value: string, from: string, to: string): string {
  const data = xdr.ScVal.fromXdr(value, 'base64');
  if (data.type !== 'scvMap') return value;
  const { amount, to_muxed_id: id } = scValToNative(data) as Record<string, unknown>;
  if (String(id) !== from) return value;
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('amount'),
      val: nativeToScVal(amount, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('to_muxed_id'),
      val: nativeToScVal(BigInt(to), { type: 'u64' }),
    }),
  ]).toXdr('base64');
}

/** The business's webhook endpoint. */
export class Receiver {
  readonly #server: Server;
  url = '';
  secret = '';
  failing = false;
  requests = 0;
  /** Verified events, in order of arrival, with duplicates. */
  readonly received: WebhookEvent[] = [];
  readonly invalid: string[] = [];

  constructor() {
    this.#server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      this.requests += 1;
      if (this.failing) return void response.writeHead(500).end();
      const body = Buffer.concat(chunks).toString();
      try {
        this.received.push(
          await verifyWebhook({
            body,
            signature: request.headers['x-muxledger-signature'] as string,
            secret: this.secret,
          }),
        );
        response.writeHead(204).end();
      } catch {
        this.invalid.push(body);
        response.writeHead(400).end();
      }
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/hook`;
    return this;
  }

  /** Each event once, however often it was delivered. */
  get events(): WebhookEvent[] {
    return [...new Map(this.received.map((e) => [e.id, e])).values()];
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

export interface Business {
  tenant: Tenant;
  pool: TestPool;
  mux: MuxLedger;
  apiKey: string;
  receiver: Receiver;
}

/** A whole deployment against the local network. */
export class System {
  readonly config: Config;
  #stop: AbortController | null = null;
  #running: Promise<void> | null = null;
  #receivers: Receiver[] = [];
  #port = 0;
  readonly signers = new Map<string, LocalSigner>();
  readonly #databases = new Map<ServiceName, Database>();

  private constructor(
    readonly chain: Chain,
    readonly rpc: ChaosRpc,
    readonly db: Database,
    readonly drop: () => Promise<void>,
    databaseUrl: string,
    feeSources: string[],
    rpcUrl: string,
  ) {
    this.config = {
      databaseUrl,
      databasePoolSize: 30,
      rpcUrl,
      rpcHeaders: {},
      backfillRpcUrl: chain.rpcUrl,
      backfillRpcHeaders: {},
      // Of another provider.
      reconcileRpcUrl: chain.rpcUrl,
      reconcileRpcHeaders: {},
      reconcileBackfillRpcUrl: chain.rpcUrl,
      reconcileBackfillRpcHeaders: {},
      networkPassphrase: chain.networkPassphrase,
      encryptionKey: randomBytes(32).toString('hex'),
      host: '127.0.0.1',
      port: 0,
      metricsPort: null,
      logLevel: process.env['TEST_LOG_LEVEL'] ?? 'silent',
      migrationsDir: MIGRATIONS,
      submitter: { kind: 'direct', secrets: feeSources, inclusionFee: 10_000n },
      authTtlLedgers: 60,
      maxAttempts: 3,
      ingestPollMs: 200,
      watchUnlistedTokens: true,
      reconcileIntervalMs: 3_600_000,
      webhookAllowHttp: true,
      webhookAllowPrivate: true,
      publicPay: true,
      rateLimitPerMinute: 1_000_000,
      trustProxy: false,
      signingPageUrl: null,
    };
  }

  static async create(rpcUrl: string, passphrase: string, databaseUrl: string): Promise<System> {
    const chain = await Chain.create(rpcUrl, passphrase);
    const rpc = await new ChaosRpc(rpcUrl).start();
    const { db, url, drop } = await createDatabase(databaseUrl);
    const feeSource = await chain.fundedAccount();
    const system = new System(chain, rpc, db, drop, url, [feeSource.secret()], rpc.url);
    await system.#reservePort();
    return system;
  }

  /** For use outside the test suite, with everything on-chain already in place. */
  static async attach(options: {
    rpcUrl: string;
    networkPassphrase: string;
    db: Database;
    drop: () => Promise<void>;
    databaseUrl: string;
    feeSources: string[];
    port?: number;
    chain?: Chain;
  }): Promise<System> {
    const chain = options.chain ?? new Chain(options.rpcUrl, options.networkPassphrase);
    const rpc = new ChaosRpc(options.rpcUrl);
    const system = new System(
      chain,
      rpc,
      options.db,
      options.drop,
      options.databaseUrl,
      options.feeSources,
      options.rpcUrl,
    );
    if (options.port) {
      system.#port = options.port;
      system.config.port = options.port;
    } else {
      await system.#reservePort();
    }
    return system;
  }

  /** A free port, fixed so that clients survive a restart. */
  async #reservePort(): Promise<void> {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    this.#port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    this.config.port = this.#port;
  }

  get apiUrl(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  useSigner(account: string, secret: string): void {
    this.signers.set(account, new LocalSigner(secret));
  }

  async receiver(): Promise<Receiver> {
    const receiver = await new Receiver().start();
    this.#receivers.push(receiver);
    return receiver;
  }

  /** A new business: pooled account, tenant, assets, API key, webhook endpoint. */
  async business(
    assets: TestAsset[],
    limits: Parameters<Chain['deployPool']>[1] = {},
  ): Promise<Business> {
    const pool = await this.chain.deployPool(
      assets.map((a) => a.contract),
      limits,
    );
    const startLedger = await this.chain.rpc.getLatestLedger();
    const tenant = await this.db.tx(async (tx) => {
      const t = await createTenant(tx, {
        name: `Biz ${randomBytes(3).toString('hex')}`,
        account: pool.address,
        operatorKeyRef: `test:${pool.address}`,
        startLedger,
      });
      for (const asset of assets) {
        await createAsset(tx, {
          tenantId: t.id,
          contract: asset.contract,
          code: asset.code,
          issuer: asset.issuer.publicKey(),
          decimals: 7,
          openingBalance: 0n,
          openingLedger: startLedger,
        });
      }
      return t;
    });
    this.signers.set(pool.address, new LocalSigner(pool.operator.secret()));
    const { key } = await createApiKey(this.db, {
      tenantId: tenant.id,
      name: 'backend',
      scopes: ['read', 'write', 'withdraw'],
    });
    const receiver = await this.receiver();
    receiver.secret = await setWebhook(
      this.db,
      new SecretBox(this.config.encryptionKey!),
      tenant.id,
      {
        url: receiver.url,
      },
    );
    return {
      tenant,
      pool,
      receiver,
      apiKey: key,
      mux: new MuxLedger({ baseUrl: this.apiUrl, apiKey: key }),
    };
  }

  start(
    services: ServiceName[] = ['api', 'ingestor', 'withdrawals', 'webhooks', 'reconciler'],
    /** Where payout keys come from, instead of those of `business()`. */
    signerFor?: (tenant: Tenant) => Promise<Ed25519Signer>,
  ): void {
    if (this.#running) throw new Error('already running');
    const logger = pino({ level: this.config.logLevel });
    this.#stop = new AbortController();
    const { signal } = this.#stop;
    this.#running = Promise.all(
      services.map((service) =>
        runServices(
          [service],
          {
            config: this.config,
            db: this.#databaseOf(service),
            logger,
            metrics: new Metrics(),
            signerFor:
              signerFor ??
              (async (tenant) => {
                const signer = this.signers.get(tenant.account!);
                if (!signer) throw new Error('no signer');
                return signer;
              }),
          },
          signal,
        ),
      ),
    ).then(() => {});
    this.#running.catch(() => {});
  }

  /** Each service has the rights that it has in production, and no others. */
  #databaseOf(service: ServiceName): Database {
    const known = this.#databases.get(service);
    if (known) return known;
    const connectionString = asRole(this.config.databaseUrl, ROLES[service]);
    const db = new Database({ connectionString, max: 15, limits: true });
    this.#databases.set(service, db);
    return db;
  }

  async stop(): Promise<void> {
    this.#stop?.abort();
    await this.#running;
    this.#running = null;
    const databases = [...this.#databases.values()];
    this.#databases.clear();
    await Promise.all(databases.map((db) => db.close()));
  }

  async onChain(business: Business, asset: TestAsset): Promise<bigint> {
    return (
      await readTokenBalance(
        this.chain.rpc,
        asset.contract,
        business.pool.address,
        this.chain.networkPassphrase,
      )
    ).amount;
  }

  async destroy(): Promise<void> {
    await this.stop().catch(() => {});
    for (const r of this.#receivers) r.stop();
    this.rpc.stop();
    await this.drop();
  }
}

/** Polls until `check` returns something truthy. */
export async function eventually<T>(
  check: () => Promise<T | undefined | null | false>,
  what: string,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

/** Somebody has seen why payouts are stopped, and starts them again. */
export async function resume({ mux }: Pick<Business, 'mux'>): Promise<void> {
  const { since } = (await mux.status()).withdrawals;
  await mux.withdrawals.resume({ since: since ?? new Date().toISOString() });
}

/** And if the books are wrong, so be it. */
export async function insist(system: System, { tenant }: Pick<Business, 'tenant'>): Promise<void> {
  await system.db.tx(async (tx) => {
    const { withdrawalsPausedAt: seen } = await getTenant(tx, tenant.id);
    await resumeWithdrawals(tx, tenant.id, 'cli:ops', seen!, {
      despiteMismatch: true,
      despiteShortfall: true,
    });
  });
}
