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
  /** What a user pays for a payout, in the smallest unit. */
  fee: bigint;
  /** What new users may have once, to try things out with. */
  gift: { asset: string; amount: bigint }[];
  /** The hosted pay page: an address is put after it. */
  payUrl: string | null;
  /** Where transactions can be looked up: a hash is put after it. */
  explorerUrl: string | null;
  /** For those who have no wallet, and want to see a payout. */
  sampleDestination: string | null;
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
  const amount = (name: string, text: string) => {
    const value = parseAmount(text);
    if (value === null) throw new Error(`${name}: "${text}" is not an amount`);
    return value;
  };
  const secret = need('ACME_SECRET');
  if (secret.length < 32) throw new Error('ACME_SECRET must have 32 characters or more');
  return {
    port: Number(read('PORT') ?? 4000),
    host: read('HOST') ?? '0.0.0.0',
    muxledgerUrl: need('MUXLEDGER_URL'),
    apiKey: need('MUXLEDGER_API_KEY'),
    webhookSecret: read('MUXLEDGER_WEBHOOK_SECRET'),
    secret,
    file: read('ACME_FILE') ?? 'acme.json',
    invite: read('ACME_INVITE'),
    fee: read('ACME_FEE') ? amount('ACME_FEE', need('ACME_FEE')) : 0n,
    gift: (read('ACME_GIFT') ?? '')
      .split(',')
      .filter((part) => part.trim() !== '')
      .map((part) => {
        const [asset = '', text = ''] = part.split('=').map((x) => x.trim());
        return { asset, amount: amount('ACME_GIFT', text) };
      }),
    payUrl: read('ACME_PAY_URL'),
    explorerUrl: read('ACME_EXPLORER_URL'),
    sampleDestination: read('ACME_SAMPLE_DESTINATION'),
    trustProxy: read('TRUST_PROXY') === '1',
    insecureCookie: read('ACME_INSECURE_COOKIE') === 'true',
  };
}
