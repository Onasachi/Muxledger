import { Address, xdr } from '@stellar/stellar-sdk';

/** The inner v1 transaction of an envelope, or null for legacy v0 envelopes. */
function innerTransaction(envelope: xdr.TransactionEnvelope): xdr.Transaction | null {
  switch (envelope.type) {
    case 'envelopeTypeTx':
      return envelope.v1.tx;
    case 'envelopeTypeTxFeeBump':
      return envelope.feeBump.tx.innerTx.v1.tx;
    default:
      return null;
  }
}

/** Address credentials of an authorization entry, whatever their version. */
export function addressCredentials(
  credentials: xdr.SorobanCredentials,
): xdr.SorobanAddressCredentials | null {
  switch (credentials.type) {
    case 'sorobanCredentialsAddress':
      return credentials.address;
    case 'sorobanCredentialsAddressV2':
      return credentials.addressV2;
    case 'sorobanCredentialsAddressWithDelegates':
      return credentials.addressWithDelegates.addressCredentials;
    default:
      return null;
  }
}

/**
 * Nonces of the authorization entries that `account` contributed to a transaction.
 *
 * A nonce identifies a payout better than a transaction hash does. The signed
 * entry is not tied to the transaction MuxLedger sent: anyone who sees it can
 * submit it in their own transaction, under a different hash. The nonce is spent
 * exactly once, wherever that happens.
 */
export function extractAuthNonces(
  envelope: string | xdr.TransactionEnvelope,
  account: string,
): bigint[] {
  const parsed =
    typeof envelope === 'string' ? xdr.TransactionEnvelope.fromXdr(envelope, 'base64') : envelope;
  const tx = innerTransaction(parsed);
  if (!tx) return [];

  const nonces: bigint[] = [];
  for (const { body } of tx.operations) {
    if (body.type !== 'invokeHostFunction') continue;
    for (const entry of body.invokeHostFunctionOp.auth) {
      const credentials = addressCredentials(entry.credentials);
      if (credentials && Address.fromScAddress(credentials.address).toString() === account) {
        nonces.push(credentials.nonce);
      }
    }
  }
  return nonces;
}
