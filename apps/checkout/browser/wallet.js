// Paying from Varial (formerly Freighter), the Stellar wallet in the browser. The server writes the
// transaction; the wallet shows it to its owner, who signs it there; the server sends it. The key
// stays in the wallet. Bundled into public/wallet.js by `pnpm --filter @muxledger/checkout build`.

import {
  getNetworkDetails,
  isConnected,
  requestAccess,
  signTransaction,
} from '@stellar/freighter-api';

/** Returns the transaction's hash once it is in a ledger. Throws words for people. */
export async function payFromWallet({ slug, networkPassphrase, onStep }) {
  onStep('Looking for your wallet…');
  const connected = await isConnected();
  if (!connected.isConnected) {
    throw new Error(
      'No Varial wallet in this browser. Install it from varial.app, or pay another way.',
    );
  }
  const access = await requestAccess();
  if (access.error || !access.address) throw new Error('The wallet did not share its address.');
  const network = await getNetworkDetails();
  if (!network.error && network.networkPassphrase !== networkPassphrase) {
    throw new Error('Your wallet is on another network: switch it to Testnet, then try again.');
  }
  onStep('Writing the payment…');
  const prepared = await post(`/api/p/${slug}/wallet`, { from: access.address });
  onStep('Sign it in your wallet…');
  const signed = await signTransaction(prepared.xdr, {
    networkPassphrase,
    address: access.address,
  });
  if (signed.error || !signed.signedTxXdr)
    throw new Error('You did not sign it. Nothing was paid.');
  onStep('Sending it…');
  const { txHash } = await post(`/api/p/${slug}/wallet/submit`, {
    xdr: signed.signedTxXdr,
    hash: prepared.hash,
  });
  return txHash;
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error ?? 'Something went wrong. Please try again.');
  return answer;
}
