import { Keypair, Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../config.js';
import { hostedAssets, loadOnboardingConfig, TESTNET_USDC_ISSUER } from './config.js';

const deployer = Keypair.random().secret();
const env = {
  DATABASE_URL: 'postgres://localhost/x',
  STELLAR_RPC_URL: 'http://localhost:8000',
  STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET,
  MUXLEDGER_ENCRYPTION_KEY: '00'.repeat(32),
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'false',
  ONBOARDING_TOKEN: 't'.repeat(32),
  ONBOARDING_SESSION_SECRET: 's'.repeat(32),
  OPERATOR_SEAL_KEY: '11'.repeat(32),
  DEPLOYER_SECRET_KEY: deployer,
};
const load = (changes: Record<string, string | undefined>) => {
  const all = { ...env, ...changes } as Record<string, string>;
  for (const [name, value] of Object.entries(changes)) if (value === undefined) delete all[name];
  return loadOnboardingConfig(loadConfig(all), all);
};

describe('the configuration of onboarding', () => {
  it('has XLM and USDC on Testnet, at 100 a payout and 1,000 a day, unless told otherwise', () => {
    const config = load({});
    expect(config.port).toBe(8090);
    expect(config.maxBusinesses).toBe(3);
    expect(config.deployer.secret()).toBe(deployer);
    expect(config.assets.map((a) => [a.code, a.issuer])).toEqual([
      ['XLM', null],
      ['USDC', TESTNET_USDC_ISSUER],
    ]);
    for (const { limits } of config.assets) {
      expect(limits).toEqual({
        maxPerTransfer: 1_000_000_000n,
        maxPerWindow: 10_000_000_000n,
        windowSeconds: 86_400n,
        allowedDestinations: [],
      });
    }
  });

  it.each([
    ['another network', { STELLAR_NETWORK_PASSPHRASE: Networks.PUBLIC }, 'Testnet only'],
    ['webhooks to private networks', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' }, 'PRIVATE'],
    ['webhooks to them by default', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: undefined }, 'PRIVATE'],
    ['webhooks over http', { WEBHOOK_ALLOW_HTTP: 'true' }, 'https'],
    ['no token', { ONBOARDING_TOKEN: undefined }, 'ONBOARDING_TOKEN'],
    ['a short token', { ONBOARDING_TOKEN: 'short' }, '32'],
    ['a short secret', { ONBOARDING_SESSION_SECRET: 'x'.repeat(31) }, '32'],
    ['one secret twice', { ONBOARDING_SESSION_SECRET: 't'.repeat(32) }, 'differ'],
    ['no deployer', { DEPLOYER_SECRET_KEY: undefined }, 'DEPLOYER_SECRET_KEY'],
    ['a deployer that is no key', { DEPLOYER_SECRET_KEY: 'SABC' }, 'DEPLOYER_SECRET_KEY'],
    ['no seal key', { OPERATOR_SEAL_KEY: undefined }, 'OPERATOR_SEAL_KEY'],
    ['a seal key that is no key', { OPERATOR_SEAL_KEY: 'nope' }, 'OPERATOR_SEAL_KEY'],
    ['the webhook key as seal key', { OPERATOR_SEAL_KEY: '00'.repeat(32) }, 'differ'],
    ['an admin that is no wallet', { ONBOARDING_ADMINS: 'GABC' }, 'ONBOARDING_ADMINS'],
    [
      'a secret key as admin',
      { ONBOARDING_ADMINS: Keypair.random().secret() },
      'ONBOARDING_ADMINS',
    ],
    ['no webhook key', { MUXLEDGER_ENCRYPTION_KEY: undefined }, 'MUXLEDGER_ENCRYPTION_KEY'],
  ])('refuses %s', (_, changes, message) => {
    expect(() => load(changes)).toThrow(ConfigError);
    expect(() => load(changes)).toThrow(message);
  });
});

describe('the admins of onboarding', () => {
  it('are nobody, unless named', () => {
    expect(load({}).admins).toEqual([]);
    const [one, two] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    expect(load({ ONBOARDING_ADMINS: ` ${one} ,${two},` }).admins).toEqual([one, two]);
  });
});

describe('the assets of a business made by onboarding', () => {
  it('are read as ASSET=perPayout/perWindow[/seconds]', () => {
    const [xlm, usdc] = hostedAssets(
      `XLM=5/50/3600, USDC:${TESTNET_USDC_ISSUER}=1/2`,
      Networks.TESTNET,
    );
    expect(xlm!.limits).toMatchObject({
      maxPerTransfer: 5n,
      maxPerWindow: 50n,
      windowSeconds: 3_600n,
    });
    expect(usdc!.limits.windowSeconds).toBe(86_400n);
    expect(usdc!.contract).toMatch(/^C[A-Z2-7]{55}$/);
  });

  it.each([
    'XLM',
    'XLM=',
    'XLM=1',
    'XLM=0/10',
    'XLM=-1/10',
    'XLM=1.5/10',
    'XLM=20/10',
    'XLM=1/10/60/1',
    'USDC=1/10',
    'USDC:GNOTANISSUER=1/10',
    'XLM=1/10,native=1/10',
  ])('refuses %j', (text) => {
    expect(() => hostedAssets(text, Networks.TESTNET)).toThrow(ConfigError);
  });
});
