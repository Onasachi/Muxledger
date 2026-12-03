/**
 * A Stellar RPC that says what it is told to say, good enough for the real ingestor, reconciler
 * and payout worker. Two of them can disagree.
 */
import type { Database, PoolEvent, Tenant } from '@muxledger/core';
import { ledgerSink } from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { Reconciler } from '@muxledger/reconciler';
import {
  endOfLedgerCursor,
  externalSignerScVal,
  isAfter,
  LocalSigner,
  parseEventId,
  RpcClient,
  RpcEventSource,
  type SubmitOutcome,
  type Submitter,
  type TopicFilter,
} from '@muxledger/stellar';
import { WithdrawalWorker, type WithdrawalWorkerOptions } from '@muxledger/withdrawals';
import {
  Address,
  Keypair,
  nativeToScVal,
  SorobanDataBuilder,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { contractId } from './fixtures.js';
import { contractEvent, type FakeTransaction, ledgerMeta, transactionMeta } from './ledger-meta.js';

const PASSPHRASE = 'a network that does not exist';

export interface Page {
  events: PoolEvent[];
  cursor: string;
  latestLedger: number;
}

export class FakeRpc {
  ledger = 1_000;
  /** Of the oldest event that it has. */
  oldest = 1;
  /** Age of the latest ledger, if it says when that closed. */
  ageMs: number | null = 1_000;
  passphrase = PASSPHRASE;
  /** What happened, if one believes this RPC. */
  events: PoolEvent[] = [];
  /** Answers `getEvents` instead. */
  page: ((cursor: string) => Page) | null = null;
  balance: () => bigint = () => 0n;
  /** Of other accounts. */
  readonly balances = new Map<string, () => bigint>();
  /** Whether it looks at what it is asked for. (One that does not is a lie that has to be seen.) */
  filters = false;
  /** Nonces that the chain remembers. */
  readonly spent = new Set<bigint>();
  rememberedFor = 17_280;
  /** Hashes of transactions that it does not have any more. */
  readonly forgotten = new Set<string>();
  operator = Keypair.random();
  /** The error that a transfer fails with when it is simulated. */
  transferError: string | null = null;
  limits = { perTransfer: 10n ** 30n, perWindow: 10n ** 30n, spent: 0n };
  readonly calls: string[] = [];
  readonly #verifier = contractId();
  readonly #policy = contractId();

  constructor(
    readonly account: string,
    readonly token: string,
  ) {}

  /** For the pool of a tenant that has nothing yet. */
  static of(books: { tenant: Tenant; asset: { contract: string } }): FakeRpc {
    return new FakeRpc(books.tenant.account!, books.asset.contract);
  }

  readonly client = new RpcClient({
    url: 'http://rpc.invalid',
    retry: { attempts: 1 },
    fetch: async (_, init) => {
      const { id, method, params } = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: never;
      };
      this.calls.push(method);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...this.#answer(method, params) }));
    },
  });

  #answer(method: string, params: never): object {
    const ok = (result: object) => ({ result: { latestLedger: this.ledger, ...result } });
    const closed =
      this.ageMs === null ? undefined : String(Math.floor((Date.now() - this.ageMs) / 1_000));
    switch (method) {
      case 'getHealth':
        return ok({
          status: 'healthy',
          oldestLedger: this.oldest,
          ledgerRetentionWindow: 120_960,
          latestLedgerCloseTime: closed,
        });
      case 'getNetwork':
        return ok({ passphrase: this.passphrase, protocolVersion: 30 });
      case 'getLatestLedger':
        return { result: { sequence: this.ledger, id: 'ff', protocolVersion: 30 } };
      case 'getEvents':
        return this.#getEvents(params, closed);
      case 'getLedgers':
        return this.#getLedgers(params);
      case 'getTransaction':
        return ok(this.#getTransaction((params as { hash: string }).hash));
      case 'getLedgerEntries':
        return ok({ entries: this.#entries((params as { keys: string[] }).keys) });
      case 'simulateTransaction':
        return ok(this.#simulate((params as { transaction: string }).transaction));
      default:
        throw new Error(`the fake RPC does not know ${method}`);
    }
  }

  #getEvents(
    params: {
      startLedger?: number;
      filters: TopicFilter[];
      pagination: { cursor?: string; limit: number };
    },
    closed: string | undefined,
  ): object {
    const { limit } = params.pagination;
    const cursor = params.pagination.cursor ?? endOfLedgerCursor(params.startLedger! - 1);
    const from = parseEventId(cursor).ledger;
    if (from < this.oldest - 1 || from > this.ledger) {
      const range = `${this.oldest} - ${this.ledger}`;
      const message = `startLedger must be within the ledger range: ${range}`;
      return { error: { code: -32_600, message } };
    }
    let page = this.page?.(cursor);
    if (!page) {
      const events = this.events
        .filter((e) => isAfter(e.id, cursor) && e.ledger <= this.ledger)
        .filter((e) => !this.filters || params.filters.some((f) => isWanted(e, f)))
        .sort((a, b) => (isAfter(a.id, b.id) ? 1 : -1))
        .slice(0, limit);
      const last = events.length === limit ? events.at(-1)!.id : endOfLedgerCursor(this.ledger);
      page = { events, cursor: last, latestLedger: this.ledger };
    }
    return {
      result: {
        events: page.events.map(rawEvent),
        cursor: page.cursor,
        latestLedger: page.latestLedger,
        oldestLedger: this.oldest,
        latestLedgerCloseTime: closed,
      },
    };
  }

  #getLedgers(params: { startLedger: number; pagination: { limit: number } }): object {
    const { startLedger: start, pagination } = params;
    if (start < this.oldest || start > this.ledger) {
      const range = `oldest ledger: ${this.oldest} and the latest ledger: ${this.ledger}`;
      return { error: { code: -32_600, message: `start ledger must be between the ${range}` } };
    }
    const ledgers = [];
    for (let n = start; n <= this.ledger && ledgers.length < pagination.limit; n++) {
      const events = this.events.filter((e) => e.ledger === n);
      const closedAt = events[0]?.closedAt ?? new Date(0);
      const metadataXdr = ledgerMeta(n, closedAt, transactionsOf(this.account, events));
      ledgers.push({ sequence: n, headerXdr: '', metadataXdr });
    }
    const { ledger: latestLedger, oldest: oldestLedger } = this;
    return { result: { ledgers, latestLedger, oldestLedger, cursor: '' } };
  }

  #getTransaction(hash: string): object {
    const events = this.events.filter((e) => e.txHash === hash && e.spentNonces !== null);
    if (events.length === 0 || this.forgotten.has(hash)) return { status: 'NOT_FOUND' };
    const nonces = new Map(events.reverse().map((e) => [e.from!, e.spentNonces!]));
    const changes = [...nonces].flatMap(([account, list]) => spending(account, list));
    const resultMetaXdr = transactionMeta([{ changes, events: [] }]).toXdr('base64');
    return { status: 'SUCCESS', resultMetaXdr };
  }

  #entries(keys: string[]): object[] {
    return keys.flatMap((encoded) => {
      const key = xdr.LedgerKey.fromXdr(encoded, 'base64');
      if (key.type === 'configSetting') {
        return [{ key: encoded, xdr: archival(this.rememberedFor).toXdr('base64') }];
      }
      if (key.type !== 'contractData') return [];
      const { contract, key: name } = key.contractData;
      if (name.type === 'scvLedgerKeyNonce' && this.spent.has(name.nonceKey.nonce)) {
        return [{ key: encoded, xdr: nonceEntry(contract, name).toXdr('base64') }];
      }
      if (name.type === 'scvLedgerKeyContractInstance') {
        return [{ key: encoded, xdr: instanceEntry(contract, name).toXdr('base64') }];
      }
      return [];
    });
  }

  #simulate(transaction: string): object {
    const tx = TransactionBuilder.fromXdr(transaction, this.passphrase) as Transaction;
    const operation = tx.operations[0] as unknown as {
      func: { invokeContract: { functionName: { toString(): string }; args: xdr.ScVal[] } };
    };
    const { functionName, args } = operation.func.invokeContract;
    const done = (value: xdr.ScVal) => ({
      results: [{ xdr: value.toXdr('base64'), auth: [] }],
      minResourceFee: '1',
      transactionData: new SorobanDataBuilder().build().toXdr('base64'),
    });
    switch (functionName.toString()) {
      case 'balance':
        return done(i128((this.balances.get(scValToNative(args[0]!)) ?? this.balance)()));
      case 'transfer':
        return this.transferError ? { error: this.transferError } : done(xdr.ScVal.scvVoid());
      case 'get_context_rules_count':
        return done(u32(1));
      case 'get_context_rule':
        if (scValToNative(args[0]!) !== 1) return { error: 'HostError: Error(Contract, #3000)' };
        return done(
          map({
            context_type: xdr.ScVal.scvVec([symbol('CallContract'), address(this.token)]),
            id: u32(1),
            name: xdr.ScVal.scvString('payout'),
            policies: xdr.ScVal.scvVec([address(this.#policy)]),
            policy_ids: xdr.ScVal.scvVec([u32(1)]),
            signer_ids: xdr.ScVal.scvVec([u32(1)]),
            signers: xdr.ScVal.scvVec([
              externalSignerScVal({
                verifier: this.#verifier,
                publicKey: this.operator.rawPublicKey(),
              }),
            ]),
            valid_until: xdr.ScVal.scvVoid(),
          }),
        );
      case 'status':
        return done(
          map({
            allowed_destinations: xdr.ScVal.scvVec([]),
            max_per_transfer: i128(this.limits.perTransfer),
            max_per_window: i128(this.limits.perWindow),
            window_seconds: u64(86_400n),
            spent_in_window: i128(this.limits.spent),
            remaining_in_window: i128(this.limits.perWindow - this.limits.spent),
          }),
        );
      default:
        throw new Error(`the fake RPC cannot simulate ${functionName}`);
    }
  }
}

// ---------------------------------------------------------------- the services

const quiet = { info() {}, warn() {}, error() {} };

export function ingestor(db: Database, tenant: Tenant, rpc: FakeRpc): Ingestor {
  const source = new RpcEventSource({ rpc: rpc.client });
  return new Ingestor({ source, sink: ledgerSink(db, tenant.id) });
}

export function reconciler(
  db: Database,
  rpc: FakeRpc,
  options: { archive?: FakeRpc; catchUpMs?: number } = {},
): Reconciler {
  return new Reconciler({
    db,
    rpc: rpc.client,
    networkPassphrase: rpc.passphrase,
    logger: quiet,
    catchUpMs: options.catchUpMs ?? 0,
    ...(options.archive && { archive: new RpcEventSource({ rpc: options.archive.client }) }),
  });
}

/** A worker, and what it signed. */
export function payouts(
  db: Database,
  rpc: FakeRpc,
  options: Partial<WithdrawalWorkerOptions> & { proof?: FakeRpc } = {},
): { worker: WithdrawalWorker; signed: string[] } {
  const signed: string[] = [];
  const outcome: SubmitOutcome = { status: 'accepted', txHash: 'aa', reference: null };
  const submitter: Submitter = {
    name: 'fake',
    concurrency: 8,
    async submit(_, auth) {
      signed.push(auth.toXdr('base64'));
      return outcome;
    },
  };
  const { proof = rpc, ...rest } = options;
  const worker = new WithdrawalWorker({
    db,
    rpc: rpc.client,
    proofRpc: proof.client,
    networkPassphrase: rpc.passphrase,
    submitter,
    signerFor: async () => new LocalSigner(rpc.operator.secret()),
    logger: quiet,
    ...rest,
  });
  return { worker, signed };
}

// ---------------------------------------------------------------- XDR

const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const address = (a: string) => new Address(a).toScVal();
const map = (entries: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(entries)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: symbol(key), val: entries[key]! })),
  );

/** In the places that their IDs name. What else is there says nothing. */
function transactionsOf(account: string, events: PoolEvent[]): FakeTransaction[] {
  const placed = events.map((e) => ({ e, at: parseEventId(e.id) }));
  const noise = contractEvent(contractId(), [symbol('noise')], xdr.ScVal.scvVoid());
  const upTo = (list: number[]) => [...Array(Math.max(-1, ...list) + 1).keys()];
  return upTo(placed.map(({ at }) => at.tx))
    .slice(1)
    .map((tx) => {
      const here = placed.filter(({ at }) => at.tx === tx);
      const operations = upTo(here.map(({ at }) => at.op)).map((op) => ({
        changes: op === 0 ? spending(account, here[0]!.e.spentNonces ?? []) : [],
        events: upTo(here.filter(({ at }) => at.op === op).map(({ at }) => at.event)).map(
          (event) => {
            const found = here.find(({ at }) => at.op === op && at.event === event);
            return found ? contractEvent(found.e.token, topicsOf(found.e), dataOf(found.e)) : noise;
          },
        ),
      }));
      return { hash: here[0]?.e.txHash ?? '00'.repeat(32), operations };
    });
}

function topicsOf(e: PoolEvent): xdr.ScVal[] {
  const parties = {
    transfer: [e.from, e.to],
    mint: [e.to],
    burn: [e.from],
    clawback: [e.from],
  }[e.type];
  return [
    symbol(e.type),
    ...parties.map((party) => address(party!)),
    xdr.ScVal.scvString(e.asset ?? 'X'),
  ];
}

const dataOf = (e: PoolEvent): xdr.ScVal =>
  e.toMuxedId === null
    ? i128(e.amount)
    : map({ amount: i128(e.amount), to_muxed_id: u64(e.toMuxedId) });

function isWanted(e: PoolEvent, { contractIds, topics }: TopicFilter): boolean {
  const own = topicsOf(e).map((topic) => topic.toXdr('base64'));
  const fits = (pattern: string[]) =>
    pattern.every((segment, i) => ['*', '**', own[i]].includes(segment)) &&
    (pattern.at(-1) === '**' || pattern.length === own.length);
  return (
    (!contractIds?.length || contractIds.includes(e.token)) &&
    (!topics?.length || topics.some(fits))
  );
}

function rawEvent(e: PoolEvent): object {
  return {
    id: e.id,
    type: 'contract',
    ledger: e.ledger,
    ledgerClosedAt: e.closedAt.toISOString(),
    contractId: e.token,
    txHash: e.txHash,
    topic: topicsOf(e).map((topic) => topic.toXdr('base64')),
    value: dataOf(e).toXdr('base64'),
  };
}

function nonceEntry(contract: xdr.ScAddress, key: xdr.ScVal): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract,
      key,
      durability: xdr.ContractDataDurability.temporary,
      val: xdr.ScVal.scvVoid(),
    } as never),
  );
}

function instanceEntry(contract: xdr.ScAddress, key: xdr.ScVal): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract,
      key,
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
          storage: null,
        } as never),
      ),
    } as never),
  );
}

function archival(minTemporaryTtl: number): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingStateArchival(
      new xdr.StateArchivalSettings({
        maxEntryTtl: 3_110_400,
        minTemporaryTtl,
        minPersistentTtl: 2_073_600,
        persistentRentRateDenominator: 1n,
        tempRentRateDenominator: 1n,
        maxEntriesToArchive: 1,
        liveSorobanStateSizeWindowSampleSize: 1,
        liveSorobanStateSizeWindowSamplePeriod: 1,
        evictionScanSize: 1,
        startingEvictionScanLevel: 1,
      } as never),
    ),
  );
}

/** What spending nonces changes. */
function spending(account: string, nonces: bigint[]): xdr.LedgerEntryChange[] {
  return nonces.map((nonce) =>
    xdr.LedgerEntryChange.ledgerEntryCreated(
      new xdr.LedgerEntry({
        lastModifiedLedgerSeq: 1,
        data: nonceEntry(
          new Address(account).toScAddress(),
          xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
        ),
        ext: xdr.LedgerEntryExt.v0(),
      } as never),
    ),
  );
}
