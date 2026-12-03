import type { PasskeyPage } from '@muxledger/stellar';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { type Config, ConfigError, type Env, integer, required, signingPage } from '../config.js';

export interface SignConfig {
  port: number;
  /** What the signing page shows to be believed. Nobody else talks to this service. */
  token: string;
  /** Pays for the accounts that customers make, and sends what they approved. */
  sponsor: Keypair;
  /** Where passkeys are made and used: the signing page. */
  page: PasskeyPage;
}

/** What the signing service needs. Not on the public network, for now. */
export function loadSignConfig(config: Config, env: Env = process.env): SignConfig {
  if (config.networkPassphrase === Networks.PUBLIC) {
    throw new ConfigError('the signing service runs on test networks only, for now');
  }
  const token = required(env, 'SIGN_TOKEN');
  if (token.length < 32) throw new ConfigError('SIGN_TOKEN must be at least 32 random characters');
  let sponsor: Keypair;
  try {
    sponsor = Keypair.fromSecret(required(env, 'SIGN_SPONSOR_SECRET_KEY'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('SIGN_SPONSOR_SECRET_KEY must be an S... secret key');
  }
  return {
    port: integer(env, 'SIGN_PORT', 8091, 1, 65_535),
    token,
    sponsor,
    page: signingPage(required(env, 'SIGNING_PAGE_URL')).page,
  };
}
