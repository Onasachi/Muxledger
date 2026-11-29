import { Address, xdr } from '@stellar/stellar-sdk';
import { decodeXdr } from './xdr.js';

/**
 * Nonces that authorizations of `account` spent in a transaction.
 *
 * A nonce identifies a payout better than a transaction hash does. The signed entry is
 * not tied to the transaction MuxLedger sent: anyone who sees it can submit it in their
 * own transaction, under a different hash. The nonce is spent exactly once, wherever that
 * happens.
 *
 * Read from what the transaction did, never from what it carried. An authorization entry
 * that nothing asks for is neither checked nor spent, so an envelope can name any nonce.
 * Spending one writes a ledger entry, and only the host can write that. (It is created, or,
 * where one that expired long ago has not been cleared away, updated.)
 */
export function spentNonces(meta: string | xdr.TransactionMeta, account: string): bigint[] {
  const parsed = typeof meta === 'string' ? decodeXdr(xdr.TransactionMeta, meta) : meta;
  const operations =
    parsed.type === 'v4' ? parsed.v4.operations : parsed.type === 'v3' ? parsed.v3.operations : [];

  const nonces: bigint[] = [];
  for (const { changes } of operations) {
    for (const change of changes) {
      const entry =
        change.type === 'ledgerEntryCreated'
          ? change.created
          : change.type === 'ledgerEntryUpdated'
            ? change.updated
            : null;
      if (entry?.data.type !== 'contractData') continue;
      const { data } = entry;
      const { contract, key } = data.contractData;
      if (
        key.type === 'scvLedgerKeyNonce' &&
        Address.fromScAddress(contract).toString() === account
      ) {
        nonces.push(key.nonceKey.nonce);
      }
    }
  }
  return nonces;
}
