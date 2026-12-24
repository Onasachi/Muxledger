import 'server-only';
import {
  type AccountReader,
  ADMIN_RULE_ID,
  ALLOWANCE_CODE,
  allowanceValidUntil,
  chainReader,
  checkNewAccount,
  checkPasskeyApproval,
  ledgerAt,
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

/** An allowance, as the page shows it to the customer, and as their browser hands it back. */
export interface ShownAllowance {
  /** Their account. */
  account: string;
  asset: { code: string; issuer: string | null };
  /** The most of one payment, in the asset's smallest unit. */
  amount: string;
  /** The most in any period. */
  per_period: string;
  period_seconds: number;
  destination: string;
  /** The business's key. */
  spender: string;
  /** When it ends by itself, as shown; null for when the customer ends it. */
  valid_until: string | null;
  /** The shared contracts that it names, as the signing service said: checked on the network. */
  verifier: string;
  policy: string;
}

/** What the check of an allowance reads of the network itself. */
export interface AllowanceReader {
  /** The SHA-256 of the code that a contract runs, in hex; null when there is none. */
  code(contract: string): Promise<string | null>;
  latestLedger(): Promise<number>;
}

/** The network could not be read, to check what the customer would sign: nothing is signed. */
export class CannotRead extends Error {}

async function reading<T>(what: () => Promise<T>): Promise<T> {
  try {
    return await what();
  } catch (error) {
    throw new CannotRead(String(error));
  }
}

/** How much later than shown an allowance may end, in ledgers: ten minutes, as time goes by. */
const END_LEEWAY = 120;

/**
 * Throws unless what the customer's passkey would sign is exactly the allowance shown: a rule for
 * this asset, with this key of the business's alone, under limits no bigger than shown and to
 * this address only, and that ends no later than shown (reckoned on the network now, at five
 * seconds a ledger, give or take ten minutes). Its verifier and payout policy have to run this
 * build's code, on the network: a policy of somebody else's might let the key take anything.
 */
export async function checkAllowance(params: {
  approval: ApprovalOptions;
  shown: ShownAllowance;
  networkPassphrase: string;
  read?: AllowanceReader;
  now?: number;
}): Promise<void> {
  const { approval, shown, networkPassphrase } = params;
  if (approval.method !== 'passkey') throw new Error('an allowance is given with a passkey');
  const read = params.read ?? (await reading(async () => allowanceReader(networkPassphrase)));
  if ((await reading(() => read.code(shown.verifier))) !== ALLOWANCE_CODE.verifier) {
    throw new Error('its verifier runs other code than this build’s');
  }
  if ((await reading(() => read.code(shown.policy))) !== ALLOWANCE_CODE.policy) {
    throw new Error('its payout policy runs other code than this build’s');
  }
  const until = allowanceValidUntil(approval.entry);
  if ((until === null) !== (shown.valid_until === null))
    throw new Error('it ends otherwise than shown');
  if (until !== null) {
    const latest = await reading(() => read.latestLedger());
    const time = new Date(shown.valid_until!);
    if (Number.isNaN(time.getTime())) throw new Error('its end is no time');
    if (until <= latest || until > ledgerAt(time, latest, params.now) + END_LEEWAY) {
      throw new Error('it ends at another time than shown');
    }
  }
  if (!Number.isInteger(shown.period_seconds)) throw new Error('not a period');
  checkPasskeyApproval({
    entry: approval.entry,
    challenge: bytes(approval.challenge),
    shown: {
      kind: 'allowance',
      account: shown.account,
      token: assetContract(shown.asset, networkPassphrase),
      spender: shown.spender,
      verifier: shown.verifier,
      policy: shown.policy,
      amount: amount(shown.amount),
      perPeriod: amount(shown.per_period),
      periodSeconds: shown.period_seconds,
      destination: shown.destination,
      validUntilLedger: until,
    },
    networkPassphrase,
  });
}

/** Throws unless what the customer's passkey would sign ends the allowance shown, and does nothing else. */
export function checkEndAllowance(
  approval: ApprovalOptions,
  shown: { account: string; rule_id: number },
  networkPassphrase: string,
): void {
  if (approval.method !== 'passkey') throw new Error('an allowance is ended with a passkey');
  checkPasskeyApproval({
    entry: approval.entry,
    challenge: bytes(approval.challenge),
    shown: { kind: 'end_allowance', account: shown.account, ruleId: shown.rule_id },
    networkPassphrase,
  });
}

/** Reads what the check of an allowance needs, of the network, itself. */
function allowanceReader(networkPassphrase: string): AllowanceReader {
  const client = rpc();
  const chain = chainReader(client, networkPassphrase);
  return { code: (contract) => chain.code(contract), latestLedger: () => client.getLatestLedger() };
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
