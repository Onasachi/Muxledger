import { parseAmount } from './units.js';

export interface Config {
  port: number;
  host: string;
  /** Where MuxLedger's API is, and the key of this business. */
  muxledgerUrl: string;
  apiKey: string;
  /** Null until the business has a webhook: then payments are seen within `syncSeconds`. */
  webhookSecret: string | null;
  /** How often the open links are checked against what arrived, with or without a webhook. */
  syncSeconds: number;
  /** Signs sessions. */
  secret: string;
  /** Where shops and links are kept. */
  file: string;
  /** Without it, no shop can sign up. Null if every shop can. */
  invite: string | null;
  /** Where this app is, as browsers reach it: the signing page sends people back here. */
  url: string;
  /** Test XLM that a customer who pays with a passkey may have once, in stroops; 0 for none. */
  gift: bigint;
  /** The Testnet key that test XLM is sent from (`S...`); null for none. */
  giftSecret: string | null;
  /**
   * The key that subscribers allow to take their payments (`S...`); null: no subscriptions. Its
   * account pays the network fees of those payments, so it holds some XLM.
   */
  collectorSecret: string | null;
  /** Where the network is: to send test XLM, and for wallets to send payments. */
  rpcUrl: string;
  networkPassphrase: string;
  /** Where transactions can be looked up: a hash is put after it. */
  explorerUrl: string | null;
  /** Behind one proxy, which says who called. */
  trustProxy: boolean;
  /** Only without TLS, on one's own machine. */
  insecureCookie: boolean;
}

type Env = Record<string, string | undefined>;

const TESTNET = 'Test SDF Network ; September 2015';

export function loadConfig(env: Env = process.env): Config {
  const read = (name: string) => env[name]?.trim() || null;
  const need = (name: string) => {
    const value = read(name);
    if (!value) throw new Error(`${name} must be set`);
    return value;
  };
  const secret = need('CHECKOUT_SECRET');
  if (secret.length < 32) throw new Error('CHECKOUT_SECRET must have 32 characters or more');
  const port = Number(read('PORT') ?? 4100);
  const giftText = read('CHECKOUT_GIFT');
  const gift = giftText === null ? 0n : parseAmount(giftText);
  if (gift === null)
    throw new Error(`CHECKOUT_GIFT: "${giftText}" is not an amount of XLM, such as 20`);
  const giftSecret = read('CHECKOUT_GIFT_SECRET');
  if (giftSecret !== null && !/^S[A-Z2-7]{55}$/.test(giftSecret)) {
    throw new Error('CHECKOUT_GIFT_SECRET must be an S... secret key, of Testnet');
  }
  const collectorSecret = read('CHECKOUT_COLLECTOR_SECRET');
  if (collectorSecret !== null && !/^S[A-Z2-7]{55}$/.test(collectorSecret)) {
    throw new Error('CHECKOUT_COLLECTOR_SECRET must be an S... secret key');
  }
  const url = (read('CHECKOUT_URL') ?? `http://localhost:${port}`).replace(/\/+$/, '');
  if (!URL.canParse(url)) throw new Error(`CHECKOUT_URL: "${url}" is not an address`);
  const networkPassphrase = read('STELLAR_NETWORK_PASSPHRASE') ?? TESTNET;
  const syncSeconds = Number(read('CHECKOUT_SYNC_SECONDS') ?? 10);
  if (!Number.isFinite(syncSeconds) || syncSeconds < 2) {
    throw new Error('CHECKOUT_SYNC_SECONDS must be 2 or more');
  }
  return {
    port,
    host: read('HOST') ?? '0.0.0.0',
    muxledgerUrl: need('MUXLEDGER_URL'),
    apiKey: need('MUXLEDGER_API_KEY'),
    webhookSecret: read('MUXLEDGER_WEBHOOK_SECRET'),
    syncSeconds,
    secret,
    file: read('CHECKOUT_FILE') ?? 'checkout.json',
    invite: read('CHECKOUT_INVITE'),
    url,
    gift,
    giftSecret,
    collectorSecret,
    rpcUrl: read('STELLAR_RPC_URL') ?? 'https://soroban-testnet.stellar.org',
    networkPassphrase,
    explorerUrl:
      read('CHECKOUT_EXPLORER_URL') ??
      (networkPassphrase === TESTNET ? 'https://stellar.expert/explorer/testnet/tx/' : null),
    trustProxy: read('TRUST_PROXY') === '1',
    insecureCookie: read('CHECKOUT_INSECURE_COOKIE') === 'true',
  };
}
