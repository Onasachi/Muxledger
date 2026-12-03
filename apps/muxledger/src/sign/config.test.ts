import { Keypair, Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { loadSignConfig } from './config.js';

const sponsor = Keypair.random().secret();
const env = {
  DATABASE_URL: 'postgres://localhost/x',
  STELLAR_RPC_URL: 'http://localhost:8000',
  STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET,
  SIGN_TOKEN: 't'.repeat(32),
  SIGN_SPONSOR_SECRET_KEY: sponsor,
  SIGN_SEAL_KEY: '44'.repeat(32),
  SIGNING_PAGE_URL: 'https://sign.example.com',
};
const load = (changes: Record<string, string | undefined>) => {
  const all = { ...env, ...changes } as Record<string, string>;
  for (const [name, value] of Object.entries(changes)) if (value === undefined) delete all[name];
  return loadSignConfig(loadConfig(all), all);
};

describe('the configuration of the signing service', () => {
  it('takes passkeys of the signing page, and only there', () => {
    const config = load({});
    expect(config.port).toBe(8091);
    expect(config.sponsor.secret()).toBe(sponsor);
    // Fee accounts get their first XLM from Testnet's friendbot, unless told otherwise.
    expect(config.friendbotUrl).toBe('https://friendbot.stellar.org');
    expect(load({ SIGN_FRIENDBOT_URL: 'none' }).friendbotUrl).toBeNull();
    expect(
      load({ STELLAR_NETWORK_PASSPHRASE: 'Standalone Network ; February 2017' }).friendbotUrl,
    ).toBeNull();
    const sealed = config.sealBox.seal(Buffer.from('S…'), 'context');
    expect(config.sealBox.open(sealed, 'context').toString()).toBe('S…');
    expect(config.page).toEqual({
      domain: 'sign.example.com',
      origins: ['https://sign.example.com'],
    });
    // On this computer, over http.
    expect(load({ SIGNING_PAGE_URL: 'http://localhost:3005/' }).page).toEqual({
      domain: 'localhost',
      origins: ['http://localhost:3005'],
    });
    // The API links to it too.
    expect(loadConfig({ ...env }).signingPageUrl).toBe('https://sign.example.com/');
    expect(loadConfig({ ...env, SIGNING_PAGE_URL: undefined }).signingPageUrl).toBeNull();
  });

  it('refuses what passkeys could not belong to, or what is not safe', () => {
    for (const url of [
      'http://sign.example.com',
      'https://sign.example.com/sign',
      'https://sign.example.com/?x=1',
      'https://user@sign.example.com',
      'https://10.0.0.1',
      'https://[::1]',
      'not a URL',
    ]) {
      expect(() => load({ SIGNING_PAGE_URL: url }), url).toThrow('SIGNING_PAGE_URL');
    }
    expect(() => load({ SIGNING_PAGE_URL: undefined })).toThrow('SIGNING_PAGE_URL');
    expect(() => load({ SIGN_TOKEN: 'short' })).toThrow('SIGN_TOKEN');
    expect(() => load({ SIGN_SEAL_KEY: undefined })).toThrow('SIGN_SEAL_KEY');
    expect(() => load({ SIGN_SEAL_KEY: 'too short' })).toThrow('SIGN_SEAL_KEY');
    expect(() => load({ SIGN_SPONSOR_SECRET_KEY: 'G'.repeat(56) })).toThrow(
      'SIGN_SPONSOR_SECRET_KEY',
    );
    expect(() => load({ STELLAR_NETWORK_PASSPHRASE: Networks.PUBLIC })).toThrow('test networks');
  });
});
