import { Asset, Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { readTokenBalance } from './asset.js';
import type { RpcClient } from './rpc.js';

export interface Holding {
  /** In the asset's smallest unit. */
  balance: bigint;
  /**
   * Whether a `G...` account can hold an issued asset at all: it needs a trustline. Null where that
   * is no question (XLM, and contracts).
   */
  trustline: boolean | null;
}

/**
 * What `holder` has of an asset, as the chain says. A `G...` account holds XLM in itself and an
 * issued asset in its trustline, which it may not have; a contract holds it in the asset's contract.
 */
export async function readHolding(
  rpc: RpcClient,
  networkPassphrase: string,
  asset: { contract: string; code: string; issuer: string | null },
  holder: string,
): Promise<Holding> {
  if (!StrKey.isValidEd25519PublicKey(holder)) {
    const { amount } = await readTokenBalance(rpc, asset.contract, holder, networkPassphrase);
    return { balance: amount, trustline: null };
  }
  const accountId = Keypair.fromPublicKey(holder).xdrAccountId();
  if (asset.issuer === null) {
    const { entries } = await rpc.getLedgerEntries([
      xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    ]);
    const data = entries[0]?.data;
    return {
      balance: data?.type === 'account' ? BigInt(data.account.balance.toString()) : 0n,
      trustline: null,
    };
  }
  const { entries } = await rpc.getLedgerEntries([
    xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({
        accountId,
        asset: new Asset(asset.code, asset.issuer).toTrustLineXDRObject(),
      }),
    ),
  ]);
  const data = entries[0]?.data;
  if (data?.type !== 'trustline') return { balance: 0n, trustline: false };
  return { balance: BigInt(data.trustLine.balance.toString()), trustline: true };
}
