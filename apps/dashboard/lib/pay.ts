import 'server-only';
import {
  isMuxedContract,
  preparePayment as prepare,
  RpcClient,
  readPayment,
  SimulationError,
  sleep,
} from '@muxledger/stellar';
import { StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import { apiUrl } from './api';

/**
 * Server side of the hosted pay page.
 *
 * Many wallets can sign any Soroban transaction long before their own send screen
 * accepts a W address. The page builds the transaction, the wallet signs it, and the
 * payer's own account pays. No key is ever involved here.
 */
export interface PayInfo {
  name: string;
  address_w: string;
  network_passphrase: string;
  assets: { asset: string; asset_contract: string; issuer: string | null; decimals: number }[];
}

/** Something to tell the payer. */
export class PayError extends Error {}

const CACHE_MS = 15_000;
const CACHE_SIZE = 1_000;
const cache = new Map<string, { at: number; info: Promise<PayInfo | null> }>();

/** Who an address belongs to. Remembered briefly: a payment asks several times. */
export async function payInfo(address: string): Promise<PayInfo | null> {
  if (!isMuxedContract(address)) return null;
  const known = cache.get(address);
  if (known && Date.now() - known.at < CACHE_MS) return known.info;
  for (const oldest of cache.keys()) {
    if (cache.size < CACHE_SIZE) break;
    cache.delete(oldest);
  }
  const info = fetchInfo(address);
  cache.set(address, { at: Date.now(), info });
  info.catch(() => cache.delete(address));
  return info;
}

async function fetchInfo(address: string): Promise<PayInfo | null> {
  const response = await fetch(`${apiUrl()}/v1/public/pay/${address}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`pay information: HTTP ${response.status}`);
  return (await response.json()) as PayInfo;
}

/** Anyone can make us do this, so only so much of it at a time. */
function limited(atOnce: number) {
  let running = 0;
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (running >= atOnce) {
      throw new PayError('Many people are paying right now. Nothing was sent. Try again soon.');
    }
    running += 1;
    try {
      return await run();
    } finally {
      running -= 1;
    }
  };
}
const preparing = limited(20);
const sending = limited(100);

function rpc(attempts?: number): RpcClient {
  const url = process.env['STELLAR_RPC_URL'];
  if (!url) throw new Error('STELLAR_RPC_URL must be set to use the pay page');
  const headers = process.env['STELLAR_RPC_HEADERS'];
  return new RpcClient({
    url,
    ...(headers && { headers: JSON.parse(headers) as Record<string, string> }),
    ...(attempts && { retry: { attempts } }),
  });
}

/** Builds the unsigned payment. */
export async function preparePayment(params: {
  info: PayInfo;
  assetContract: string;
  amount: string;
  from: string;
}): Promise<string> {
  const { info, from } = params;
  if (!StrKey.isValidEd25519PublicKey(from)) {
    throw new PayError('Connect a wallet with a Stellar account (G…).');
  }
  try {
    return await preparing(() =>
      prepare(rpc(), info.network_passphrase, {
        token: params.assetContract,
        from,
        to: info.address_w,
        amount: BigInt(params.amount),
      }),
    );
  } catch (error) {
    if (error instanceof SimulationError) {
      throw new PayError(
        error.contractError === 10
          ? 'Your account does not hold enough of this asset.'
          : error.contractError === 13 || error.contractError === 6
            ? 'Your account does not hold this asset.'
            : 'The network refused this payment.',
      );
    }
    if (error instanceof Error && error.message.includes('does not exist')) {
      throw new PayError('Your account does not exist on this network.');
    }
    throw error;
  }
}

/** By then a transaction that was taken before is there, if it was taken. */
const LEDGERS_LATER = 2;

/** A payment of ours is far below this. */
const MAX_XDR = 20_000;

/** Payments on their way. Asking again about one waits for the same answer. */
const underWay = new Map<string, Promise<Receipt>>();

export interface Receipt {
  hash: string;
  ledger: number;
}

/** Sends a signed payment and waits for it. Refuses anything but a payment to this address. */
export async function submitPayment(info: PayInfo, signed: string): Promise<Receipt> {
  const payment = signed.length <= MAX_XDR ? readPayment(signed) : null;
  if (
    payment?.to !== info.address_w ||
    !info.assets.some((a) => a.asset_contract === payment.token)
  ) {
    throw new PayError('That is not a payment to this address. Nothing was sent.');
  }
  const tx = TransactionBuilder.fromXdr(signed, info.network_passphrase);
  const hash = Buffer.from(tx.hash()).toString('hex');
  const known = underWay.get(hash);
  if (known) return known;
  const outcome = sending(() => send(hash, signed)).finally(() => underWay.delete(hash));
  underWay.set(hash, outcome);
  return outcome;
}

/**
 * From the moment a transaction is handed to the network, not knowing is not the same as
 * failing. Whoever hears "nothing was sent" pays again.
 */
async function send(hash: string, signed: string): Promise<Receipt> {
  const client = rpc();
  const unknown = () =>
    new PayError(`The outcome is not known yet. Before paying again, look up transaction ${hash}.`);
  const look = () => client.getTransaction(hash).catch(() => null);

  // Once: an answer that got lost may have been another one.
  const sent = await rpc(1)
    .sendTransaction(signed)
    .catch(() => null);
  // Also the answer about a transaction that was sent before, and is happening or has happened.
  const busy = sent?.status === 'TRY_AGAIN_LATER';
  const refused = busy || sent?.status === 'ERROR';
  let seen: number | null = null;
  for (let i = 0; i < 60; i++) {
    const result = await look();
    if (result?.status === 'SUCCESS') return { hash, ledger: result.ledger! };
    if (result?.status === 'FAILED') throw new PayError('The payment failed. Nothing was sent.');
    if (refused && result) {
      seen ??= result.latestLedger;
      if (result.latestLedger >= seen + LEDGERS_LATER) {
        throw new PayError(
          busy
            ? 'The network is busy. Nothing was sent. Try again in a moment.'
            : 'The network refused this transaction. Nothing was sent.',
        );
      }
    }
    await sleep(1_000);
  }
  throw unknown();
}
