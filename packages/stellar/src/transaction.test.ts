import { Address, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { spentNonces } from './transaction.js';

const POOL = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const OTHER = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

const entry = (account: string, key: xdr.ScVal) =>
  new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: new Address(account).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.temporary,
        val: xdr.ScVal.scvVoid(),
      } as never),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  } as never);

const nonce = (account: string, n: bigint) =>
  entry(account, xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: n })));

const meta = (...operations: xdr.LedgerEntryChange[][]) =>
  xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: operations.map(
        (changes) =>
          new xdr.OperationMetaV2({ ext: xdr.ExtensionPoint.v0(), changes, events: [] } as never),
      ),
      txChangesAfter: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    } as never),
  );

describe('nonces that a transaction spent', () => {
  const { ledgerEntryCreated, ledgerEntryUpdated, ledgerEntryState, ledgerEntryRemoved } =
    xdr.LedgerEntryChange;

  it('are entries that it wrote', () => {
    const changes = meta(
      [ledgerEntryCreated(nonce(POOL, 1n))],
      [ledgerEntryCreated(nonce(POOL, -2n)), ledgerEntryCreated(nonce(OTHER, 3n))],
    );
    expect(spentNonces(changes, POOL)).toEqual([1n, -2n]);
    expect(spentNonces(changes.toXdr('base64'), POOL)).toEqual([1n, -2n]);
    expect(spentNonces(changes, OTHER)).toEqual([3n]);
  });

  it('are also entries in the place of one that had expired', () => {
    const changes = meta([ledgerEntryState(nonce(POOL, 7n)), ledgerEntryUpdated(nonce(POOL, 7n))]);
    expect(spentNonces(changes, POOL)).toEqual([7n]);
  });

  it('are not entries that it only read, or that were cleared away, or other entries', () => {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(POOL).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 5n })),
        durability: xdr.ContractDataDurability.temporary,
      }),
    );
    const changes = meta([
      ledgerEntryState(nonce(POOL, 5n)),
      ledgerEntryRemoved(key),
      ledgerEntryCreated(entry(POOL, xdr.ScVal.scvU32(5))),
      ledgerEntryUpdated(entry(POOL, xdr.ScVal.scvU32(6))),
    ]);
    expect(spentNonces(changes, POOL)).toEqual([]);
  });
});
