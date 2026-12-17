import {
  Address,
  nativeToScVal,
  Operation,
  rpc,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

/**
 * Payments from a wallet in the browser (Varial, formerly Freighter). This server writes the
 * transaction, the wallet shows it and signs it, and this server sends it, but only if it is the
 * very transaction it wrote. The wallet's key never leaves the wallet, and the money goes from the
 * wallet straight to the link's address: this server never holds it.
 */
export interface WalletPayments {
  /** The transaction to sign: a transfer of `amount` of the asset, from `from` to `to`. */
  prepare(params: {
    from: string;
    assetContract: string;
    to: string;
    amount: bigint;
  }): Promise<{ xdr: string; hash: string }>;
  /** Sends the signed transaction, if it is the one with `hash`. Returns once it is in a ledger. */
  submit(signedXdr: string, hash: string): Promise<string>;
}

export class WalletError extends Error {}

export function networkWallets(params: {
  rpcUrl: string;
  networkPassphrase: string;
}): WalletPayments {
  const server = new rpc.Server(params.rpcUrl, { allowHttp: params.rpcUrl.startsWith('http://') });
  const { networkPassphrase } = params;

  return {
    async prepare({ from, assetContract, to, amount }) {
      if (!StrKey.isValidEd25519PublicKey(from)) {
        throw new WalletError('The wallet gave an address that is not a Stellar account.');
      }
      const source = await server.getAccount(from).catch(() => {
        throw new WalletError('That account does not exist on this network yet. Fund it first.');
      });
      const transaction = new TransactionBuilder(source, { fee: '1000000', networkPassphrase })
        .addOperation(
          Operation.invokeContractFunction({
            contract: assetContract,
            function: 'transfer',
            args: [
              new Address(from).toScVal(),
              new Address(to).toScVal(),
              nativeToScVal(amount, { type: 'i128' }),
            ],
          }),
        )
        .setTimeout(300)
        .build();
      let prepared: Awaited<ReturnType<typeof server.prepareTransaction>>;
      try {
        prepared = await server.prepareTransaction(transaction);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WalletError(
          /balance|insufficient|Error\(Contract, #10\)/i.test(detail)
            ? 'Your wallet holds less than that.'
            : /trustline|Error\(Contract, #13\)/i.test(detail)
              ? 'Your wallet cannot hold this asset: add it in your wallet first.'
              : 'The network would refuse this payment.',
        );
      }
      return { xdr: prepared.toXDR(), hash: Buffer.from(prepared.hash()).toString('hex') };
    },

    async submit(signedXdr, hash) {
      let signed: ReturnType<typeof TransactionBuilder.fromXDR>;
      try {
        signed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
      } catch {
        throw new WalletError('The wallet gave back something that is not a transaction.');
      }
      // The signature covers the hash: the same hash is the same transaction, to the last byte.
      if (Buffer.from(signed.hash()).toString('hex') !== hash) {
        throw new WalletError('The wallet signed another transaction than this page asked for.');
      }
      const sent = await server.sendTransaction(signed);
      if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
        throw new WalletError('The network refused the transaction. Nothing was paid.');
      }
      for (let tries = 0; tries < 30; tries++) {
        const landed = await server.getTransaction(sent.hash);
        if (landed.status === 'SUCCESS') return sent.hash;
        if (landed.status === 'FAILED') {
          throw new WalletError('The transaction failed on the network. Nothing was paid.');
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      throw new WalletError('The transaction is not in a ledger after a minute. Look it up later.');
    },
  };
}
