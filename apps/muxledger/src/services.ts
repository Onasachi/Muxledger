import { setMaxListeners } from 'node:events';
import { buildServer } from '@muxledger/api';
import {
  accountWatchStore,
  booksDigest,
  type Database,
  ledgerSink,
  listTenants,
  ROLES,
  recordIngestError,
  SecretBox,
  type Tenant,
  unlistedSink,
} from '@muxledger/core';
import { AccountWatch, Ingestor, isExpectedInterruption } from '@muxledger/ingestor';
import { Reconciler } from '@muxledger/reconciler';
import {
  DirectSubmitter,
  type Ed25519Signer,
  LedgerMetaSource,
  RelayerSubmitter,
  RpcClient,
  RpcEventSource,
  readContractInstance,
  type Submitter,
  sleep,
} from '@muxledger/stellar';
import { WebhookDispatcher } from '@muxledger/webhooks';
import { WithdrawalWorker } from '@muxledger/withdrawals';
import { Keypair } from '@stellar/stellar-sdk';
import type { Logger } from 'pino';
import { artifacts } from './commands/account.js';
import { type Config, ConfigError } from './config.js';
import type { Metrics } from './metrics.js';
import { businessMaker } from './onboarding/business.js';
import { loadOnboardingConfig } from './onboarding/config.js';
import { buildOnboardingServer } from './onboarding/server.js';
import { loadSignConfig } from './sign/config.js';
import { SigningDesk } from './sign/desk.js';
import { buildSignServer } from './sign/server.js';

export const SERVICES = ['api', 'ingestor', 'withdrawals', 'webhooks', 'reconciler'] as const;
/** Run only where they are named, each in a process of its own. */
export const OPTIONAL_SERVICES = ['onboarding', 'sign'] as const;
export type ServiceName = (typeof SERVICES)[number] | (typeof OPTIONAL_SERVICES)[number];

export interface Context {
  config: Config;
  db: Database;
  logger: Logger;
  metrics: Metrics;
  signerFor(tenant: Tenant): Promise<Ed25519Signer>;
}

/** Runs a service until aborted. Rejects if it cannot start. */
export type Service = (ctx: Context, signal: AbortSignal) => Promise<void>;

/**
 * Waits until an RPC has said that it serves the right network. One that serves another
 * has ledgers with the same numbers, and everything in them would look like ours.
 */
async function assertNetwork(
  { config, logger }: Context,
  uses: readonly RpcUse[],
  signal: AbortSignal,
): Promise<void> {
  for (const use of uses) {
    if (use === 'backfill' && !config.backfillRpcUrl) continue;
    if (use === 'reconcileBackfill' && !config.reconcileBackfillRpcUrl) continue;
    const rpc = rpcFor(config, use);
    for (;;) {
      try {
        const { passphrase } = await rpc.getNetwork(signal);
        if (passphrase === config.networkPassphrase) break;
        throw new ConfigError(
          `the ${use} RPC is on "${passphrase}", not "${config.networkPassphrase}"`,
        );
      } catch (error) {
        if (error instanceof ConfigError || signal.aborted) throw error;
        logger.warn({ err: error, use }, 'cannot reach the RPC');
        await sleep(2_000, signal);
      }
    }
  }
}

export type RpcUse = 'live' | 'backfill' | 'reconcile' | 'reconcileBackfill';

/**
 * Where the reconciler reads events that its RPC has no more. Not where ingestion has read
 * them: that would be asking the same one twice. Unless there is only one opinion anyway.
 */
export function archiveOf(urls: {
  reconcile: string | null | undefined;
  backfill: string | null | undefined;
  reconcileBackfill: string | null | undefined;
}): 'backfill' | 'reconcileBackfill' | null {
  if (urls.reconcileBackfill) return 'reconcileBackfill';
  return urls.backfill && !urls.reconcile ? 'backfill' : null;
}

/** Each endpoint gets its own credentials and nobody else's. */
export function rpcFor(config: Config, use: RpcUse = 'live'): RpcClient {
  if (use === 'reconcileBackfill' && config.reconcileBackfillRpcUrl) {
    return new RpcClient({
      url: config.reconcileBackfillRpcUrl,
      headers: config.reconcileBackfillRpcHeaders,
    });
  }
  if (use === 'backfill' && config.backfillRpcUrl) {
    return new RpcClient({
      url: config.backfillRpcUrl,
      headers: config.backfillRpcHeaders,
    });
  }
  if (use === 'reconcile' && config.reconcileRpcUrl) {
    return new RpcClient({ url: config.reconcileRpcUrl, headers: config.reconcileRpcHeaders });
  }
  return new RpcClient({ url: config.rpcUrl, headers: config.rpcHeaders });
}

const api: Service = async ({ config, db, logger }, signal) => {
  const app = await buildServer({
    db,
    networkPassphrase: config.networkPassphrase,
    logger,
    rateLimitPerMinute: config.rateLimitPerMinute,
    publicPay: config.publicPay,
    trustProxy: config.trustProxy,
    ...(config.signingPageUrl && { signingPageUrl: config.signingPageUrl }),
    rpc: rpcFor(config),
    reconcileStaleMs: Math.max(900_000, 3 * config.reconcileIntervalMs),
  });
  await app.listen({ host: config.host, port: config.port });
  await aborted(signal);
  await app.close();
};

/**
 * One process ingests at a time; others stand by and take over when it dies. Running
 * several would be safe, just wasteful.
 */
const ingestor: Service = async (ctx, signal) => {
  await assertNetwork(ctx, ['live', 'backfill'], signal);
  while (!signal.aborted) {
    await ctx.db.tryLock('muxledger:ingestor', () => ingestAll(ctx, signal));
    await sleep(5_000, signal).catch(() => {});
  }
};

async function ingestAll(ctx: Context, signal: AbortSignal): Promise<void> {
  const { config, db, logger, metrics } = ctx;
  const rpc = rpcFor(config);
  const source = new RpcEventSource({ rpc });
  const backfill = config.backfillRpcUrl
    ? new LedgerMetaSource({ rpc: rpcFor(config, 'backfill') })
    : undefined;

  const running = new Map<string, Promise<void>>();
  const start = (tenant: Tenant) => {
    const log = logger.child({ tenant: tenant.id });
    const main = new Ingestor({
      source,
      ...(backfill && { backfill }),
      pollMs: config.ingestPollMs,
      sink: ledgerSink(db, tenant.id, (counts) => {
        for (const [booking, n] of Object.entries(counts)) {
          metrics.bookings.inc({ tenant: tenant.id, booking }, n);
        }
        if (Object.keys(counts).length > 0) log.info({ counts }, 'booked');
      }),
      onPoll: (r) => {
        metrics.ingestLedger.set({ tenant: tenant.id }, r.ledger);
        metrics.ingestLag.set({ tenant: tenant.id }, Math.max(0, r.latestLedger - r.ledger));
        if (r.backfilling) log.warn({ ledger: r.ledger }, 'backfilling');
      },
      onError: (error, retryInMs) => {
        const name = error instanceof Error ? error.name : 'unknown';
        metrics.ingestErrors.inc({ tenant: tenant.id, error: name });
        const level = isExpectedInterruption(error) ? 'warn' : 'error';
        log[level]({ err: error, retryInMs }, 'ingestion interrupted');
        recordIngestError(db, tenant.id, 'main', String(error)).catch(() => {});
      },
    });
    const runs = [main.run(signal)];
    if (config.watchUnlistedTokens) {
      runs.push(
        new Ingestor({
          source,
          mode: 'incoming',
          pollMs: Math.max(10_000, config.ingestPollMs * 10),
          sink: unlistedSink(db, tenant.id),
          onError: (error) => log.warn({ err: error }, 'watching unlisted tokens failed'),
        }).run(signal),
      );
    }
    running.set(
      tenant.id,
      Promise.all(runs).then(() => {}),
    );
    log.info({ account: tenant.account }, 'following');
  };

  // What arrives in the accounts that customers hold, for every business at once.
  const watching = new AccountWatch({
    source,
    store: accountWatchStore(db),
    latestLedger: (s) => rpc.getLatestLedger(s),
    pollMs: Math.max(2_000, config.ingestPollMs),
    onPoll: (r) => {
      if (r.deposits > 0) logger.info({ deposits: r.deposits, ledger: r.ledger }, 'deposits seen');
    },
    onError: (error, retryInMs) => {
      const level = isExpectedInterruption(error) ? 'warn' : 'error';
      logger[level]({ err: error, retryInMs }, 'watching accounts interrupted');
    },
    onSkip: (from, to) =>
      logger.error({ from, to }, 'ledgers skipped: what arrived in them is not reported'),
  }).run(signal);

  while (!signal.aborted) {
    try {
      for (const tenant of await listTenants(db)) if (!running.has(tenant.id)) start(tenant);
    } catch (error) {
      logger.error({ err: error }, 'cannot list tenants');
    }
    await sleep(5_000, signal).catch(() => {});
  }
  await Promise.all([...running.values(), watching]);
}

export function buildSubmitter(ctx: Pick<Context, 'config' | 'db'>): Submitter {
  const { config, db } = ctx;
  switch (config.submitter.kind) {
    case 'direct':
      return new DirectSubmitter({
        rpc: rpcFor(config),
        networkPassphrase: config.networkPassphrase,
        sources: config.submitter.secrets.map((s) => Keypair.fromSecret(s)),
        inclusionFee: config.submitter.inclusionFee,
        // Shared by all processes, so no two use one sequence number.
        tryLock: (key, fn) => db.tryLock(`muxledger:${key}`, fn),
      });
    case 'relayer':
      return new RelayerSubmitter({
        baseUrl: config.submitter.url,
        apiKey: config.submitter.apiKey,
        concurrency: config.submitter.concurrency,
        ...(config.submitter.pluginId && { pluginId: config.submitter.pluginId }),
      });
    case 'none':
      throw new ConfigError('SUBMITTER must be set to run the withdrawals service');
  }
}

const withdrawals: Service = async (ctx, signal) => {
  const { config, db, logger, metrics } = ctx;
  if (config.submitter.kind === 'none') {
    logger.warn({}, 'SUBMITTER is none: payouts are queued, not sent');
    return aborted(signal);
  }
  await assertNetwork(ctx, ['live', 'reconcile'], signal);
  await new WithdrawalWorker({
    db,
    rpc: rpcFor(config),
    proofRpc: rpcFor(config, 'reconcile'),
    networkPassphrase: config.networkPassphrase,
    submitter: buildSubmitter(ctx),
    signerFor: ctx.signerFor,
    logger,
    authTtlLedgers: config.authTtlLedgers,
    maxAttempts: config.maxAttempts,
    onOutcome: (outcome) => metrics.submissions.inc({ outcome }),
  }).run(signal);
};

const webhooks: Service = async ({ config, db, logger, metrics }, signal) => {
  if (config.encryptionKey === null) {
    throw new ConfigError('MUXLEDGER_ENCRYPTION_KEY is required to send webhooks');
  }
  await new WebhookDispatcher({
    db,
    box: new SecretBox(config.encryptionKey),
    logger,
    policy: { allowHttp: config.webhookAllowHttp, allowPrivate: config.webhookAllowPrivate },
    onDelivery: (outcome) => metrics.deliveries.inc({ outcome }),
  }).run(signal);
};

const reconciler: Service = async (ctx, signal) => {
  const { config, db, logger, metrics } = ctx;
  const older = archiveOf({
    reconcile: config.reconcileRpcUrl,
    backfill: config.backfillRpcUrl,
    reconcileBackfill: config.reconcileBackfillRpcUrl,
  });
  await assertNetwork(ctx, ['reconcile', ...(older ? [older] : [])], signal);
  // Where logs go, the database cannot follow: rewriting the books would not go unnoticed.
  const digest = () =>
    booksDigest(db).then(
      (digest) => logger.info({ digest }, 'books'),
      (error: unknown) => logger.warn({ err: error }, 'cannot compute the digest of the books'),
    );
  void digest();
  const daily = setInterval(digest, 86_400_000);
  // Not a reason to keep running.
  daily.unref();
  aborted(signal).then(() => clearInterval(daily));
  await new Reconciler({
    db,
    rpc: rpcFor(config, 'reconcile'),
    ...(older && { archive: new LedgerMetaSource({ rpc: rpcFor(config, older) }) }),
    networkPassphrase: config.networkPassphrase,
    logger,
    intervalMs: config.reconcileIntervalMs,
    onResult: (result, asset) => {
      if (result.status !== 'ok' && result.status !== 'mismatch') return;
      const labels = { tenant: asset.tenantId, asset: asset.contract };
      metrics.mismatch.set(labels, result.status === 'mismatch' ? 1 : 0);
      metrics.difference.set(labels, Number(result.difference));
      metrics.reconciledAt.set(labels, Date.now() / 1_000);
    },
  }).run(signal);
};

/**
 * Makes businesses for developers who sign in to the dashboard with a wallet. Only the dashboard
 * talks to it, and only as its own database role, which lets it do that and no more.
 */
const onboarding: Service = async (ctx, signal) => {
  const { config, db, logger } = ctx;
  const own = loadOnboardingConfig(config);
  const { rows } = await db.query<{ role: string }>('SELECT session_user AS role');
  if (rows[0]?.role !== ROLES.onboarding) {
    throw new ConfigError(
      `onboarding connects as ${ROLES.onboarding}, not ${rows[0]?.role}: what the database lets ` +
        'that role do is what keeps it to businesses that it made',
    );
  }
  await assertNetwork(ctx, ['live'], signal);
  const rpc = rpcFor(config);
  for (const asset of own.assets) {
    const { exists, isStellarAsset } = await readContractInstance(rpc, asset.contract);
    if (!exists || !isStellarAsset) {
      throw new ConfigError(`${asset.code} has no Stellar Asset Contract at ${asset.contract}`);
    }
  }
  const maker = businessMaker({
    db,
    rpc,
    networkPassphrase: config.networkPassphrase,
    deployer: own.deployer,
    wasm: artifacts(),
    sealBox: own.sealBox,
    assets: own.assets,
    maxBusinesses: own.maxBusinesses,
  });
  const app = await buildOnboardingServer({
    db,
    logger,
    token: own.token,
    sessionSecret: own.sessionSecret,
    webhookBox: own.webhookBox,
    assets: own.assets,
    admins: own.admins,
    makeBusiness: maker.make,
  });
  // Stellar archives what nobody extends: every six hours, what would go within a month.
  const keep = () =>
    maker.keep().then(
      (extended) => {
        if (extended.length > 0) logger.info({ extended }, 'kept from being archived');
      },
      (error: unknown) => logger.warn({ err: error }, 'cannot keep accounts from being archived'),
    );
  void keep();
  const keeping = setInterval(keep, 6 * 3_600_000);
  keeping.unref();
  await app.listen({ host: config.host, port: own.port });
  logger.info({ deployer: own.deployer.publicKey(), port: own.port }, 'onboarding');
  await aborted(signal);
  clearInterval(keeping);
  await app.close();
};

/**
 * Sees through what customers do on the signing page: makes the accounts that they alone control,
 * adds the devices that they approve, and sends the payments that they sign. Only the signing page
 * talks to it, and only as its own database role, which lets it do that and no more.
 */
const sign: Service = async (ctx, signal) => {
  const { config, db, logger } = ctx;
  const own = loadSignConfig(config);
  const { rows } = await db.query<{ role: string }>('SELECT session_user AS role');
  if (rows[0]?.role !== ROLES.sign) {
    throw new ConfigError(
      `the signing service connects as ${ROLES.sign}, not ${rows[0]?.role}: what the database ` +
        'lets that role do is what keeps it to what customers did',
    );
  }
  await assertNetwork(ctx, ['live'], signal);
  const desk = new SigningDesk({
    db,
    rpc: rpcFor(config),
    networkPassphrase: config.networkPassphrase,
    sponsor: own.sponsor,
    sealBox: own.sealBox,
    ...(own.friendbotUrl && { fund: friendbot(own.friendbotUrl) }),
    wasm: artifacts(),
    page: own.page,
    logger,
  });
  const app = await buildSignServer({ desk, logger, token: own.token });
  // The verifier and policy that accounts use, before the first customer needs them.
  void desk
    .contracts()
    .catch((error: unknown) =>
      logger.warn({ err: error }, 'cannot deploy the contracts that accounts use yet'),
    );
  const tidy = () =>
    desk.tidy().catch((error: unknown) => logger.warn({ err: error }, 'cannot tidy up'));
  const tidying = setInterval(tidy, 30_000);
  tidying.unref();
  // Stellar archives what nobody extends: every six hours, what would go within a month.
  const keep = () =>
    desk.keep().then(
      (extended) => {
        if (extended.length > 0) logger.info({ extended }, 'kept from being archived');
      },
      (error: unknown) => logger.warn({ err: error }, 'cannot keep accounts from being archived'),
    );
  void keep();
  const keeping = setInterval(keep, 6 * 3_600_000);
  keeping.unref();
  await app.listen({ host: config.host, port: own.port });
  logger.info(
    { sponsor: own.sponsor.publicKey(), port: own.port, page: own.page.origins[0] },
    'signing service',
  );
  await aborted(signal);
  clearInterval(tidying);
  clearInterval(keeping);
  await app.close();
};

/** Asks a test network's friendbot for XLM. An account that has some already is fine. */
function friendbot(url: string) {
  return async (address: string): Promise<void> => {
    const response = await fetch(`${url}?addr=${encodeURIComponent(address)}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return;
    const text = await response.text().catch(() => '');
    if (/already ?exist|already funded/i.test(text)) return;
    throw new Error(`friendbot answered HTTP ${response.status}`);
  };
}

const REGISTRY: Record<ServiceName, Service> = {
  api,
  ingestor,
  withdrawals,
  webhooks,
  reconciler,
  onboarding,
  sign,
};

/**
 * Runs services until aborted. If one fails to start or dies, all are stopped and the
 * error is thrown, so that the process exits and its supervisor restarts it.
 */
export async function runServices(
  names: readonly ServiceName[],
  ctx: Context,
  signal: AbortSignal,
): Promise<void> {
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  // Every loop of every tenant waits on this one signal. The number is bounded by the
  // number of tenants, not growing over time.
  setMaxListeners(0, combined);
  const results = await Promise.allSettled(
    names.map(async (name) => {
      ctx.logger.info({ service: name }, 'starting');
      try {
        await REGISTRY[name]({ ...ctx, logger: ctx.logger.child({ service: name }) }, combined);
      } catch (error) {
        // Told to stop before it had started.
        if (signal.aborted) return;
        stop.abort();
        throw error;
      }
    }),
  );
  for (const r of results) if (r.status === 'rejected') throw r.reason;
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
