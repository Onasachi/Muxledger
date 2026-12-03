import { readFileSync } from 'node:fs';

export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface Config {
  databaseUrl: string;
  databasePoolSize: number;
  rpcUrl: string;
  rpcHeaders: Record<string, string>;
  backfillRpcUrl: string | null;
  backfillRpcHeaders: Record<string, string>;
  reconcileRpcUrl: string | null;
  reconcileRpcHeaders: Record<string, string>;
  reconcileBackfillRpcUrl: string | null;
  reconcileBackfillRpcHeaders: Record<string, string>;
  networkPassphrase: string;
  /** Only for services that send webhooks, and commands that set them up. */
  encryptionKey: string | null;
  host: string;
  port: number;
  metricsPort: number | null;
  logLevel: string;
  migrationsDir: string;
  submitter:
    | { kind: 'direct'; secrets: string[]; inclusionFee: bigint }
    | {
        kind: 'relayer';
        url: string;
        apiKey: string;
        pluginId: string | null;
        concurrency: number;
      }
    | { kind: 'none' };
  authTtlLedgers: number;
  maxAttempts: number;
  ingestPollMs: number;
  watchUnlistedTokens: boolean;
  reconcileIntervalMs: number;
  webhookAllowHttp: boolean;
  /** False where people who only signed in set webhooks: then none goes to a private network. */
  webhookAllowPrivate: boolean;
  publicPay: boolean;
  rateLimitPerMinute: number;
  trustProxy: false | number | string;
  /** Where customers make accounts that they alone control, and approve payments. */
  signingPageUrl: string | null;
}

/**
 * Reads a variable, or the file that `NAME_FILE` points at (Docker and Kubernetes
 * secrets).
 */
export function read(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return env[name]?.trim() || undefined;
}

export function required(env: Env, name: string): string {
  const value = read(env, name);
  if (value === undefined) throw new ConfigError(`${name} (or ${name}_FILE) is required`);
  return value;
}

export function integer(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = read(env, name);
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function flag(env: Env, name: string, fallback: boolean): boolean {
  const value = read(env, name);
  if (value === undefined) return fallback;
  if (['true', '1', 'yes', 'on'].includes(value.toLowerCase())) return true;
  if (['false', '0', 'no', 'off'].includes(value.toLowerCase())) return false;
  throw new ConfigError(`${name} must be true or false`);
}

/** How long signatures are valid. */
export const authTtlLedgers = (env: Env = process.env) =>
  integer(env, 'WITHDRAWAL_AUTH_TTL_LEDGERS', 60, 5, 10_000);

export function loadConfig(env: Env = process.env): Config {
  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    databasePoolSize: integer(env, 'DATABASE_POOL_SIZE', 20, 4, 500),
    rpcUrl: required(env, 'STELLAR_RPC_URL'),
    rpcHeaders: headers(env, 'STELLAR_RPC_HEADERS'),
    backfillRpcUrl: read(env, 'BACKFILL_RPC_URL') ?? null,
    backfillRpcHeaders: headers(env, 'BACKFILL_RPC_HEADERS'),
    reconcileRpcUrl: read(env, 'RECONCILE_RPC_URL') ?? null,
    reconcileRpcHeaders: headers(env, 'RECONCILE_RPC_HEADERS'),
    reconcileBackfillRpcUrl: read(env, 'RECONCILE_BACKFILL_RPC_URL') ?? null,
    reconcileBackfillRpcHeaders: headers(env, 'RECONCILE_BACKFILL_RPC_HEADERS'),
    networkPassphrase: required(env, 'STELLAR_NETWORK_PASSPHRASE'),
    encryptionKey: read(env, 'MUXLEDGER_ENCRYPTION_KEY') ?? null,
    host: read(env, 'HOST') ?? '0.0.0.0',
    port: integer(env, 'PORT', 8080, 0, 65_535),
    metricsPort: read(env, 'METRICS_PORT') ? integer(env, 'METRICS_PORT', 9090, 0, 65_535) : null,
    logLevel: read(env, 'LOG_LEVEL') ?? 'info',
    migrationsDir: migrationsDir(env),
    submitter: submitter(env),
    authTtlLedgers: authTtlLedgers(env),
    maxAttempts: integer(env, 'WITHDRAWAL_MAX_ATTEMPTS', 3, 1, 20),
    // (So that it is never far behind because of this, whatever is asked for.)
    ingestPollMs: Math.min(integer(env, 'INGEST_POLL_MS', 1_000, 50, 60_000), 5_000),
    watchUnlistedTokens: flag(env, 'WATCH_UNLISTED_TOKENS', true),
    reconcileIntervalMs: integer(env, 'RECONCILE_INTERVAL_SECONDS', 300, 5, 86_400) * 1_000,
    webhookAllowHttp: flag(env, 'WEBHOOK_ALLOW_HTTP', false),
    webhookAllowPrivate: flag(env, 'WEBHOOK_ALLOW_PRIVATE_NETWORKS', true),
    publicPay: flag(env, 'PUBLIC_PAY', false),
    rateLimitPerMinute: integer(env, 'RATE_LIMIT_PER_MINUTE', 600, 1, 1_000_000),
    trustProxy: proxies(env),
    signingPageUrl: (() => {
      const text = read(env, 'SIGNING_PAGE_URL');
      return text === undefined ? null : signingPage(text).href;
    })(),
  };
}

/**
 * How many proxies are in front, or their addresses. Believing everybody would let anyone
 * choose the address that limits apply to.
 */
function proxies(env: Env): Config['trustProxy'] {
  const value = read(env, 'TRUST_PROXY')?.toLowerCase() ?? 'false';
  if (['false', 'no', 'off', '0'].includes(value)) return false;
  if (['true', 'yes', 'on'].includes(value)) return 1;
  if (/^\d$/.test(value)) return Number(value);
  if (!value.split(',').every((part) => /^\s*[0-9a-f.:]+(\/\d{1,3})?\s*$/.test(part))) {
    throw new ConfigError('TRUST_PROXY must be false, a number of proxies, or their addresses');
  }
  return value;
}

export function migrationsDir(env: Env = process.env): string {
  return (
    read(env, 'MIGRATIONS_DIR') ?? new URL('../../../deploy/migrations', import.meta.url).pathname
  );
}

export function headers(env: Env, name: string): Record<string, string> {
  const json = read(env, name);
  if (json === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === 'object') {
      return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
    }
  } catch {}
  throw new ConfigError(`${name} must be a JSON object`);
}

function submitter(env: Env): Config['submitter'] {
  const kind = read(env, 'SUBMITTER') ?? 'none';
  switch (kind) {
    case 'direct':
      return {
        kind,
        secrets: required(env, 'SUBMITTER_SECRET_KEYS')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        inclusionFee: BigInt(integer(env, 'SUBMITTER_INCLUSION_FEE', 10_000, 100, 100_000_000)),
      };
    case 'relayer':
      return {
        kind,
        url: required(env, 'RELAYER_URL'),
        apiKey: required(env, 'RELAYER_API_KEY'),
        pluginId: read(env, 'RELAYER_PLUGIN_ID') ?? null,
        concurrency: integer(env, 'RELAYER_CONCURRENCY', 8, 1, 1_000),
      };
    case 'none':
      return { kind };
    default:
      throw new ConfigError('SUBMITTER must be direct, relayer or none');
  }
}

/**
 * The signing page: `https://` and a domain of its own (or `http://localhost`, on this computer).
 * Passkeys belong to its domain, and accounts take their signatures only from there.
 */
export function signingPage(text: string): URL & { page: { domain: string; origins: string[] } } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError('SIGNING_PAGE_URL must be the URL of the signing page');
  }
  const local = url.hostname === 'localhost';
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && local)) ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    /^[\d.]+$|^\[/.test(url.hostname)
  ) {
    throw new ConfigError(
      'SIGNING_PAGE_URL must be https:// and a domain of its own, with no path (http://localhost ' +
        'on this computer): passkeys belong to that domain',
    );
  }
  return Object.assign(url, { page: { domain: url.hostname, origins: [url.origin] } });
}
