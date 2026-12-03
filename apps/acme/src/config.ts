import { parseAmount } from './units.js';

export interface Config {
  port: number;
  host: string;
  /** Where MuxLedger's API is, and the key of this business. */
  muxledgerUrl: string;
  apiKey: string;
  /** Null until the business has a webhook. */
  webhookSecret: string | null;
  /** Signs sessions. */
  secret: string;
  /** Where users are kept. */
  file: string;
  /** Without it, nobody can sign up. Null if everybody can. */
  invite: string | null;
  /** Where this app is, as browsers reach it: the signing page sends users back here. */
  url: string;
  /** Test XLM that a new user may have once, in stroops; 0 for none. */
  gift: bigint;
  /** The Testnet key that test XLM is sent from (`S...`); null for none. */
  giftSecret: string | null;
  /** Where the network is, to send test XLM with. */
  rpcUrl: string | null;
  networkPassphrase: string;
  /** Where transactions can be looked up: a hash is put after it. */
  explorerUrl: string | null;
  /** Behind one proxy, which says who called. */
  trustProxy: boolean;
  /** Only without TLS, on one's own machine. */
  insecureCookie: boolean;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const read = (name: string) => env[name]?.trim() || null;
  const need = (name: string) => {
    const value = read(name);
    if (!value) throw new Error(`${name} must be set`);
    return value;
  };
  const secret = need('ACME_SECRET');
  if (secret.length < 32) throw new Error('ACME_SECRET must have 32 characters or more');
  const port = Number(read('PORT') ?? 4000);
  // `5`, or `XLM=5` as it was written before: test money is XLM, sent on the network.
  const giftText = read('ACME_GIFT');
  let gift = 0n;
  if (giftText) {
    const [asset, amount] = giftText.includes('=') ? giftText.split('=') : ['XLM', giftText];
    const parsed = parseAmount(amount?.trim() ?? '');
    if (asset?.trim().toUpperCase() !== 'XLM' || parsed === null) {
      throw new Error(`ACME_GIFT: "${giftText}" is not an amount of XLM, such as 5`);
    }
    gift = parsed;
  }
  const giftSecret = read('ACME_GIFT_SECRET');
  if (giftSecret !== null && !/^S[A-Z2-7]{55}$/.test(giftSecret)) {
    throw new Error('ACME_GIFT_SECRET must be an S... secret key, of Testnet');
  }
  const url = (read('ACME_URL') ?? `http://localhost:${port}`).replace(/\/+$/, '');
  if (!URL.canParse(url)) throw new Error(`ACME_URL: "${url}" is not an address`);
  return {
    port,
    host: read('HOST') ?? '0.0.0.0',
    muxledgerUrl: need('MUXLEDGER_URL'),
    apiKey: need('MUXLEDGER_API_KEY'),
    webhookSecret: read('MUXLEDGER_WEBHOOK_SECRET'),
    secret,
    file: read('ACME_FILE') ?? 'acme.json',
    invite: read('ACME_INVITE'),
    url,
    gift,
    giftSecret,
    rpcUrl: read('STELLAR_RPC_URL'),
    networkPassphrase: read('STELLAR_NETWORK_PASSPHRASE') ?? 'Test SDF Network ; September 2015',
    explorerUrl: read('ACME_EXPLORER_URL'),
    trustProxy: read('TRUST_PROXY') === '1',
    insecureCookie: read('ACME_INSECURE_COOKIE') === 'true',
  };
}
