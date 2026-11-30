/** Ledgers as an RPC with full history serves them, with nothing in them but events. */
import { StrKey, xdr } from '@stellar/stellar-sdk';

export interface FakeTransaction {
  hash: string;
  /** By operation. */
  operations: { changes: xdr.LedgerEntryChange[]; events: xdr.ContractEvent[] }[];
}

const ZERO = '00'.repeat(32);

export function ledgerMeta(
  ledgerSeq: number,
  closedAt: Date,
  transactions: FakeTransaction[],
): string {
  return xdr.LedgerCloseMeta.v1(
    new xdr.LedgerCloseMetaV1({
      ext: xdr.LedgerCloseMetaExt.v0(),
      ledgerHeader: new xdr.LedgerHeaderHistoryEntry({
        hash: ZERO,
        header: new xdr.LedgerHeader({
          ledgerVersion: 30,
          previousLedgerHash: ZERO,
          scpValue: new xdr.StellarValue({
            txSetHash: ZERO,
            closeTime: BigInt(Math.floor(closedAt.getTime() / 1_000)),
            upgrades: [],
            ext: xdr.StellarValueExt.stellarValueBasic(),
          }),
          txSetResultHash: ZERO,
          bucketListHash: ZERO,
          ledgerSeq,
          totalCoins: 0n,
          feePool: 0n,
          inflationSeq: 0,
          idPool: 0n,
          baseFee: 100,
          baseReserve: 5_000_000,
          maxTxSetSize: 100,
          skipList: [ZERO, ZERO, ZERO, ZERO],
          ext: xdr.LedgerHeaderExt.v0(),
        }),
        ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
      }),
      txSet: xdr.GeneralizedTransactionSet.v1TxSet(
        new xdr.TransactionSetV1({ previousLedgerHash: ZERO, phases: [] }),
      ),
      txProcessing: transactions.map(
        ({ hash, operations }) =>
          new xdr.TransactionResultMeta({
            result: new xdr.TransactionResultPair({
              transactionHash: hash,
              result: new xdr.TransactionResult({
                feeCharged: 100n,
                result: xdr.TransactionResultResult.txSuccess([]),
                ext: xdr.TransactionResultExt.v0(),
              }),
            }),
            feeProcessing: [],
            txApplyProcessing: transactionMeta(operations),
          }),
      ),
      upgradesProcessing: [],
      scpInfo: [],
      totalByteSizeOfLiveSorobanState: 0n,
      evictedKeys: [],
      unused: [],
    }),
  ).toXdr('base64');
}

export function transactionMeta(operations: FakeTransaction['operations']): xdr.TransactionMeta {
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: operations.map(
        ({ changes, events }) =>
          new xdr.OperationMetaV2({ ext: xdr.ExtensionPoint.v0(), changes, events }),
      ),
      txChangesAfter: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }),
  );
}

export const contractEvent = (
  contract: string,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
): xdr.ContractEvent =>
  new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: new xdr.ContractId(StrKey.decodeContract(contract)),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
  });
