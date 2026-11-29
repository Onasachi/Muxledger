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

export async function payInfo(address: string): Promise<PayInfo | null> {
  if (!isMuxedContract(address)) return null;
  const response = await fetch(`${apiUrl()}/v1/public/pay/${address}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`pay information: HTTP ${response.status}`);
  return (await response.json()) as PayInfo;
}

function rpc(): RpcClient {
  const url = process.env['STELLAR_RPC_URL'];
  if (!url) throw new Error('STELLAR_RPC_URL must be set to use the pay page');
  const headers = process.env['STELLAR_RPC_HEADERS'];
  return new RpcClient({
    url,
    ...(headers && { headers: JSON.parse(headers) as Record<string, string> }),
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
    return await prepare(rpc(), info.network_passphrase, {
      token: params.assetContract,
      from,
      to: info.address_w,
      amount: BigInt(params.amount),
    });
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

/** Sends a signed payment and waits for it. Refuses anything but a payment to this address. */
export async function submitPayment(
  info: PayInfo,
  signed: string,
): Promise<{ hash: string; ledger: number }> {
  const payment = readPayment(signed);
  if (
    payment?.to !== info.address_w ||
    !info.assets.some((a) => a.asset_contract === payment.token)
  ) {
    throw new PayError('That is not a payment to this address.');
  }
  const client = rpc();
  const tx = TransactionBuilder.fromXdr(signed, info.network_passphrase);
  const hash = Buffer.from(tx.hash()).toString('hex');
  const sent = await client.sendTransaction(signed);
  if (sent.status === 'ERROR') throw new PayError('The network refused this transaction.');
  if (sent.status === 'TRY_AGAIN_LATER') {
    throw new PayError('The network is busy. Try again in a moment.');
  }
  for (let i = 0; i < 60; i++) {
    const result = await client.getTransaction(hash);
    if (result.status === 'SUCCESS') return { hash, ledger: result.ledger! };
    if (result.status === 'FAILED') throw new PayError('The payment failed. Nothing was sent.');
    await sleep(1_000);
  }
  throw new PayError(`The outcome is not known yet. Look up transaction ${hash}.`);
}
