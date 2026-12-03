import { SecretBox } from '@muxledger/core';
import { assetContractId, parseAsset } from '@muxledger/stellar';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { type Config, ConfigError, type Env, integer, read, required } from '../config.js';
import type { HostedAsset } from './business.js';

/** Circle's USDC on Testnet. */
export const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

/** 100 per payout and 1,000 a day, of XLM and of USDC (7 decimals each). */
const TESTNET_ASSETS = [
  'native=1000000000/10000000000',
  `USDC:${TESTNET_USDC_ISSUER}=1000000000/10000000000`,
].join(',');

export interface OnboardingConfig {
  port: number;
  token: string;
  sessionSecret: string;
  /** Seals the payout keys of the businesses that onboarding makes. */
  sealBox: SecretBox;
  /** Seals webhook secrets, as the webhooks service opens them. */
  webhookBox: SecretBox;
  /** Pays for the contracts of new businesses. */
  deployer: Keypair;
  assets: HostedAsset[];
  maxBusinesses: number;
  /** Wallets that read and decide requests for an invitation. */
  admins: string[];
}

/**
 * What onboarding needs. It refuses what would make it unsafe: another network than Testnet (for
 * now), and webhooks that may reach private networks, since whoever signs in sets their own.
 */
export function loadOnboardingConfig(config: Config, env: Env = process.env): OnboardingConfig {
  if (config.networkPassphrase !== Networks.TESTNET) {
    throw new ConfigError('onboarding runs on Testnet only, for now');
  }
  if (config.webhookAllowPrivate) {
    throw new ConfigError(
      'developers who sign in set their own webhooks: set WEBHOOK_ALLOW_PRIVATE_NETWORKS=false, ' +
        'so that none can reach this server or its network',
    );
  }
  if (config.webhookAllowHttp) {
    throw new ConfigError(
      'developers who sign in get webhooks over https: unset WEBHOOK_ALLOW_HTTP',
    );
  }
  if (config.encryptionKey === null) {
    throw new ConfigError('MUXLEDGER_ENCRYPTION_KEY is needed to seal webhook secrets');
  }
  const secret = (name: string) => {
    const value = required(env, name);
    if (value.length < 32) throw new ConfigError(`${name} must be at least 32 random characters`);
    return value;
  };
  const token = secret('ONBOARDING_TOKEN');
  const sessionSecret = secret('ONBOARDING_SESSION_SECRET');
  if (token === sessionSecret) {
    throw new ConfigError('ONBOARDING_TOKEN and ONBOARDING_SESSION_SECRET must differ');
  }
  let deployer: Keypair;
  try {
    deployer = Keypair.fromSecret(required(env, 'DEPLOYER_SECRET_KEY'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('DEPLOYER_SECRET_KEY must be an S... secret key');
  }
  const sealKey = required(env, 'OPERATOR_SEAL_KEY');
  if (config.encryptionKey.split(',').some((key) => sealKey.split(',').includes(key))) {
    throw new ConfigError('OPERATOR_SEAL_KEY must differ from MUXLEDGER_ENCRYPTION_KEY');
  }
  return {
    port: integer(env, 'ONBOARDING_PORT', 8090, 1, 65_535),
    token,
    sessionSecret,
    sealBox: box('OPERATOR_SEAL_KEY', sealKey),
    webhookBox: box('MUXLEDGER_ENCRYPTION_KEY', config.encryptionKey),
    deployer,
    assets: hostedAssets(
      read(env, 'ONBOARDING_ASSETS') ?? TESTNET_ASSETS,
      config.networkPassphrase,
    ),
    maxBusinesses: integer(env, 'ONBOARDING_MAX_BUSINESSES', 3, 1, 1_000),
    admins: admins(read(env, 'ONBOARDING_ADMINS') ?? ''),
  };
}

/** `G...` addresses, separated by commas. */
function admins(text: string): string[] {
  const all = text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const address of all) {
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new ConfigError('ONBOARDING_ADMINS is a list of G... addresses, separated by commas');
    }
  }
  return all;
}

function box(name: string, keys: string): SecretBox {
  try {
    return new SecretBox(keys);
  } catch {
    throw new ConfigError(`${name} must be 32 bytes, as base64 or hex`);
  }
}

/** `ASSET=maxPerPayout/maxPerWindow[/seconds]`, separated by commas. */
export function hostedAssets(text: string, networkPassphrase: string): HostedAsset[] {
  const assets = text.split(',').map((part) => {
    const at = part.lastIndexOf('=');
    const [perPayout, perWindow, window = '86400', ...rest] = part
      .slice(at + 1)
      .trim()
      .split('/');
    const whole = (n: string | undefined) => (n && /^[1-9]\d{0,30}$/.test(n) ? BigInt(n) : null);
    const limits = [whole(perPayout), whole(perWindow), whole(window)];
    if (at < 1 || rest.length > 0 || limits.includes(null)) {
      throw new ConfigError('ONBOARDING_ASSETS is ASSET=maxPerPayout/maxPerWindow[/seconds],...');
    }
    let identity: ReturnType<typeof parseAsset>;
    try {
      identity = parseAsset(part.slice(0, at).trim());
    } catch (error) {
      throw new ConfigError(`ONBOARDING_ASSETS: ${(error as Error).message}`);
    }
    const [maxPerTransfer, maxPerWindow, windowSeconds] = limits as [bigint, bigint, bigint];
    if (maxPerTransfer > maxPerWindow) {
      throw new ConfigError('ONBOARDING_ASSETS: a payout cannot be more than a window allows');
    }
    return {
      code: identity.code,
      issuer: identity.issuer,
      contract: assetContractId(identity, networkPassphrase),
      limits: { maxPerTransfer, maxPerWindow, windowSeconds, allowedDestinations: [] },
    };
  });
  if (new Set(assets.map((a) => a.contract)).size !== assets.length) {
    throw new ConfigError('ONBOARDING_ASSETS names an asset twice');
  }
  return assets;
}
