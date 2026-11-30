import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const required = {
  DATABASE_URL: 'postgres://localhost/x',
  STELLAR_RPC_URL: 'http://localhost:8000',
  STELLAR_NETWORK_PASSPHRASE: 'Test',
  MUXLEDGER_ENCRYPTION_KEY: '00'.repeat(32),
};
const load = (env: Record<string, string>) => loadConfig({ ...required, ...env });

describe('TRUST_PROXY', () => {
  it.each([
    ['', false],
    ['false', false],
    ['0', false],
    // Not everybody: the one that is in front.
    ['true', 1],
    ['2', 2],
    ['10.0.0.0/8', '10.0.0.0/8'],
    ['127.0.0.1, fd00::/8', '127.0.0.1, fd00::/8'],
  ])('%j means %j', (value, meaning) => {
    expect(load({ TRUST_PROXY: value }).trustProxy).toBe(meaning);
  });

  it.each(['everyone', '*', 'example.com', '10.0.0.0/8;evil'])('%j is refused', (value) => {
    expect(() => load({ TRUST_PROXY: value })).toThrow(ConfigError);
  });
});

describe('the configuration', () => {
  it('names what is missing', () => {
    const { STELLAR_RPC_URL: _, ...rest } = required;
    expect(() => loadConfig(rest)).toThrow('STELLAR_RPC_URL');
  });

  it('refuses numbers that make no sense', () => {
    expect(() => load({ PORT: 'http' })).toThrow('PORT must be an integer');
    expect(() => load({ WITHDRAWAL_AUTH_TTL_LEDGERS: '1' })).toThrow('between 5');
  });

  it('polls often enough, whatever is asked for', () => {
    expect(load({ INGEST_POLL_MS: '60000' }).ingestPollMs).toBe(5_000);
    expect(load({ INGEST_POLL_MS: '700' }).ingestPollMs).toBe(700);
    expect(() => load({ INGEST_POLL_MS: '60001' })).toThrow('between 50');
  });
});
