import 'server-only';
import {
  type AccountReader,
  ADMIN_RULE_ID,
  chainReader,
  checkNewAccount,
  checkPasskeyApproval,
  passkeyKeyData,
  passkeyPublicKey,
  RpcClient,
  readContextRules,
  readPayment,
} from '@muxledger/stellar';
import { Asset } from '@stellar/stellar-sdk';
import type { ApprovalOptions } from './sign';

/**
 * What a customer signs is checked here, against what the page shows them, before their passkey
 * or wallet is asked: a passkey signs a digest and shows nothing of what it is, so whoever
 * prepared it could otherwise have them approve something else. The signing service prepares;
 * this page, in a process of its own, judges.
 */

/** A payment, as the page shows it to the customer, and as their browser hands it back. */
export interface ShownPayment {
  /** Their account. */
  account: string;
  asset: { code: string; issuer: string | null };
  /** In the asset's smallest unit. */
  amount: string;
  destination: string;
  /** What they pay back of the network fee, in stroops of XLM, as shown; null when the business pays it. */
  fee: string | null;
}

const bytes = (text: string) => Buffer.from(text, 'base64url');
const amount = (text: string) => {
  if (!/^\d{1,39}$/.test(text)) throw new Error('not an amount');
  return BigInt(text);
};

/** The contract of an asset, on this network. */
export function assetContract(
  asset: { code: string; issuer: string | null },
  networkPassphrase: string,
): string {
  return (asset.issuer === null ? Asset.native() : new Asset(asset.code, asset.issuer)).contractId(
    networkPassphrase,
  );
}

/** Throws unless what the customer would sign for a payment is the payment shown, and nothing more. */
export function checkPayment(
  approval: ApprovalOptions,
  shown: ShownPayment,
  networkPassphrase: string,
): void {
  const token = assetContract(shown.asset, networkPassphrase);
  if (approval.method === 'wallet') {
    // The wallet shows what it signs as well. Checked all the same: not every customer reads it.
    const paid = readPayment(approval.transaction);
    if (
      approval.network_passphrase !== networkPassphrase ||
      approval.address !== shown.account ||
      paid === null ||
      paid.from !== shown.account ||
      paid.to !== shown.destination ||
      paid.token !== token ||
      paid.amount !== amount(shown.amount)
    ) {
      throw new Error('the transaction is not the payment shown');
    }
    return;
  }
  checkPasskeyApproval({
    entry: approval.entry,
    challenge: bytes(approval.challenge),
    shown: {
      kind: 'payment',
      account: shown.account,
      token,
      amount: amount(shown.amount),
      destination: shown.destination,
      fee: shown.fee === null ? null : amount(shown.fee),
    },
    networkPassphrase,
  });
}

/**
 * Throws unless approving a backup device adds exactly the passkey that this browser just made,
 * for this page's domain, with the verifier that the account's passkeys have on the network: a
 * verifier of somebody else's might take any signature, and the account would be theirs.
 */
export async function checkDevice(params: {
  approval: ApprovalOptions;
  account: string;
  /** Where the browser is: the domain that the passkey was made for. */
  domain: string;
  made: { credential_id: string; public_key: string };
  verifierOf: (account: string) => Promise<string>;
  networkPassphrase: string;
}): Promise<void> {
  const { approval } = params;
  if (approval.method !== 'passkey') throw new Error('a backup device is approved with a passkey');
  if (approval.rp_id !== params.domain) throw new Error('it is for passkeys of another domain');
  const keyData = passkeyKeyData({
    publicKey: passkeyPublicKey(bytes(params.made.public_key)),
    domain: params.domain,
    credentialId: bytes(params.made.credential_id),
  });
  checkPasskeyApproval({
    entry: approval.entry,
    challenge: bytes(approval.challenge),
    shown: {
      kind: 'add_device',
      account: params.account,
      signer: { verifier: await params.verifierOf(params.account), publicKey: keyData },
    },
    networkPassphrase: params.networkPassphrase,
  });
}

/** The network, as this page reads it itself. */
function rpc(): RpcClient {
  const url = process.env['STELLAR_RPC_URL'];
  if (!url) throw new Error('STELLAR_RPC_URL is not set: the page cannot read the account');
  const headers = process.env['STELLAR_RPC_HEADERS'];
  return new RpcClient({
    url,
    ...(headers && { headers: JSON.parse(headers) as Record<string, string> }),
  });
}

/**
 * Throws unless the account that was just made for the customer is theirs alone, on the network:
 * this build's account, whose only signer is the passkey that this browser made, for this page's
 * domain (checkNewAccount). An AccountCheckError says it is not; anything else, that the network
 * could not be read.
 */
export async function checkAccount(params: {
  account: string;
  domain: string;
  made: { credential_id: string; public_key: string };
  networkPassphrase: string;
  read?: AccountReader;
}): Promise<void> {
  const keyData = passkeyKeyData({
    publicKey: passkeyPublicKey(bytes(params.made.public_key)),
    domain: params.domain,
    credentialId: bytes(params.made.credential_id),
  });
  await checkNewAccount(params.read ?? chainReader(rpc(), params.networkPassphrase), {
    account: params.account,
    keyData,
  });
}

/** The verifier that the passkeys of an account's owner have, as the network says: one for all. */
export async function verifierOnChain(account: string, networkPassphrase: string): Promise<string> {
  const owner = (await readContextRules(rpc(), networkPassphrase, account)).find(
    (rule) => rule.id === ADMIN_RULE_ID,
  );
  const verifiers = new Set(
    (owner?.signers ?? []).flatMap((s) => (s.kind === 'external' ? [s.verifier] : [])),
  );
  if (verifiers.size !== 1) throw new Error('the account has no single verifier of passkeys');
  return [...verifiers][0]!;
}
