import {
  Address,
  Asset,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

/**
 * Test XLM, sent on the network from the app's own Testnet account, so that somebody who has just
 * made an account with a passkey has something to pay with. It goes to their account like any
 * other payment, and MuxLedger reports it as a deposit.
 */
export interface Gifter {
  /** Where it is sent from. */
  readonly address: string;
  /** Returns the hash of the transaction, once it is in a ledger. */
  send(to: string, amount: bigint): Promise<string>;
}

export function networkGifter(params: {
  secret: string;
  rpcUrl: string;
  networkPassphrase: string;
}): Gifter {
  const key = Keypair.fromSecret(params.secret);
  const server = new rpc.Server(params.rpcUrl, { allowHttp: params.rpcUrl.startsWith('http://') });
  const xlm = Asset.native().contractId(params.networkPassphrase);

  const send = async (to: string, amount: bigint): Promise<string> => {
    const source = await server.getAccount(key.publicKey());
    const transaction = new TransactionBuilder(source, {
      fee: '1000000',
      networkPassphrase: params.networkPassphrase,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: xlm,
          function: 'transfer',
          args: [
            new Address(key.publicKey()).toScVal(),
            new Address(to).toScVal(),
            nativeToScVal(amount, { type: 'i128' }),
          ],
        }),
      )
      .setTimeout(120)
      .build();
    const prepared = await server.prepareTransaction(transaction);
    prepared.sign(key);
    const sent = await server.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw new Error('the network refused the transaction');
    for (let tries = 0; tries < 30; tries++) {
      const landed = await server.getTransaction(sent.hash);
      if (landed.status === 'SUCCESS') return sent.hash;
      if (landed.status === 'FAILED') throw new Error('the transaction failed on the network');
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new Error('the transaction did not land within a minute');
  };

  // One at a time: one account, one sequence number.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    address: key.publicKey(),
    send: (to, amount) => {
      const run = queue.then(() => send(to, amount));
      queue = run.catch(() => {});
      return run;
    },
  };
}
