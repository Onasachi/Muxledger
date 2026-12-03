import { SecretBox } from '@muxledger/core';
import type { PasskeyPage } from '@muxledger/stellar';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import {
  type Config,
  ConfigError,
  type Env,
  integer,
  read,
  required,
  signingPage,
} from '../config.js';

export interface SignConfig {
  port: number;
  /** What the signing page shows to be believed. Nobody else talks to this service. */
  token: string;
  /** Deploys the verifier and policy that accounts use, and keeps them from being archived. */
  sponsor: Keypair;
  /** Seals the keys of businesses' fee accounts. */
  sealBox: SecretBox;
  /** Where new fee accounts get their first XLM, on test networks; none elsewhere. */
  friendbotUrl: string | null;
  /** Where passkeys are made and used: the signing page. */
  page: PasskeyPage;
}

/** Test networks give XLM away; on other networks, businesses fund their fee accounts. */
const FRIENDBOTS: Record<string, string> = {
  [Networks.TESTNET]: 'https://friendbot.stellar.org',
  [Networks.FUTURENET]: 'https://friendbot-futurenet.stellar.org',
};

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
  let sealBox: SecretBox;
  try {
    sealBox = new SecretBox(required(env, 'SIGN_SEAL_KEY'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('SIGN_SEAL_KEY must be 32 bytes, as base64 or hex');
  }
  const friendbot = read(env, 'SIGN_FRIENDBOT_URL');
  return {
    port: integer(env, 'SIGN_PORT', 8091, 1, 65_535),
    token,
    sponsor,
    sealBox,
    friendbotUrl:
      friendbot === 'none' ? null : (friendbot ?? FRIENDBOTS[config.networkPassphrase] ?? null),
    page: signingPage(required(env, 'SIGNING_PAGE_URL')).page,
  };
}
