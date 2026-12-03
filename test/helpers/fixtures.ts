import { randomBytes } from 'node:crypto';
import {
  type Asset,
  advanceCursor,
  type Booking,
  beginAttempt,
  bookEvent,
  type Customer,
  createAsset,
  createCustomer,
  createTenant,
  type Database,
  type Failing,
  failWithdrawal,
  getCursor,
  getTenant,
  getWithdrawal,
  isBacked,
  ledgerTotalAt,
  type PoolEvent,
  type PooledTenant,
  pooled,
  type Queryable,
  recordReconciliation,
  requestWithdrawal,
  resolveAsset,
  resumeWithdrawals,
  type Tenant,
  type Withdrawal,
} from '@muxledger/core';
import { endOfLedgerCursor, formatEventId, parseAddress, parseEventId } from '@muxledger/stellar';
import { hash, Keypair, StrKey } from '@stellar/stellar-sdk';

export const contractId = () => StrKey.encodeContract(randomBytes(32));
export const accountAddress = () => Keypair.random().publicKey();

/** Somebody is reading the chain, and has been all the time. (Old schemas do not know of that.) */
export async function isReading(db: Queryable, tenantId: string): Promise<void> {
  const { rowCount: known } = await db.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = 'ingest_cursor' AND column_name = 'unnoticed_by_signer'`,
  );
  await db.query(
    `UPDATE ingest_cursor SET polled_at = now() WHERE tenant_id = $1 AND stream = 'main'`,
    [tenantId],
  );
  if (!known) return;
  await db.query(
    `UPDATE ingest_cursor SET unnoticed_by_signer = false, unnoticed_by_comparer = false
      WHERE tenant_id = $1`,
    [tenantId],
  );
}

/** The next event of the same operation, otherwise the same. */
export function another(event: PoolEvent): PoolEvent {
  const eventIndex = event.eventIndex + 1;
  const id = formatEventId({ ...parseEventId(event.id), event: eventIndex });
  return { ...event, eventIndex, id };
}

/** A tenant with one asset, and a fake chain that emits events into its books. */
export class Books {
  /** Tip of the fake chain. */
  ledger = 1_000;
  #events = 0;

  constructor(
    readonly db: Database,
    readonly tenant: PooledTenant,
    readonly asset: Asset,
  ) {}

  static async create(db: Database, options: { openingBalance?: bigint } = {}): Promise<Books> {
    const issuer = accountAddress();
    return db.tx(async (tx) => {
      const tenant = pooled(
        await createTenant(tx, {
          name: 'Acme',
          account: contractId(),
          startLedger: 1_000,
        }),
      );
      const asset = await createAsset(tx, {
        tenantId: tenant.id,
        contract: contractId(),
        code: 'USDC',
        issuer,
        decimals: 7,
        openingBalance: options.openingBalance ?? 0n,
        openingLedger: 1_000,
      });
      await isReading(tx, tenant.id);
      return new Books(db, tenant, asset);
    });
  }

  customer(ref = `user_${randomBytes(4).toString('hex')}`): Promise<Customer> {
    return this.db.tx((tx) => createCustomer(tx, this.tenant.id, ref));
  }

  /** A new event on the fake chain, in a new ledger. */
  event(overrides: Partial<PoolEvent> & { amount: bigint }): PoolEvent {
    this.ledger += 1;
    const n = ++this.#events;
    const base: PoolEvent = {
      type: 'transfer',
      from: accountAddress(),
      to: this.tenant.account,
      toMuxedId: null,
      hasUnusableMuxedId: false,
      asset: `USDC:${this.asset.issuer}`,
      amount: 0n,
      ledger: this.ledger,
      id: '',
      txHash: Buffer.from(hash(`${this.tenant.id}:${n}`)).toString('hex'),
      opIndex: 0,
      eventIndex: 0,
      closedAt: new Date(1_800_000_000_000 + this.ledger * 1_000),
      token: this.asset.contract,
      spentNonces: null,
    };
    const event = { ...base, ...overrides };
    return {
      ...event,
      id:
        event.id || formatEventId({ ledger: event.ledger, tx: n, op: 0, event: event.eventIndex }),
    };
  }

  async book(event: PoolEvent): Promise<Booking[]> {
    return this.db.tx(async (tx) =>
      bookEvent(tx, this.tenant, await resolveAsset(tx, this.tenant.id, this.asset.id), event),
    );
  }

  /** Books events and moves the cursor to the tip, in one transaction, like the ingestor. */
  async ingest(events: PoolEvent[], through = this.ledger): Promise<Booking[]> {
    return this.db.tx(async (tx) => {
      const { cursor } = await getCursor(tx, this.tenant.id, 'main');
      const asset = await resolveAsset(tx, this.tenant.id, this.asset.id);
      const bookings: Booking[] = [];
      for (const event of events)
        bookings.push(...(await bookEvent(tx, this.tenant, asset, event)));
      await advanceCursor(tx, {
        tenantId: this.tenant.id,
        stream: 'main',
        from: cursor,
        to: endOfLedgerCursor(through),
        ledgerSeq: through,
        latestLedger: this.ledger,
      });
      return bookings;
    });
  }

  async deposit(customer: Customer | null, amount: bigint): Promise<PoolEvent> {
    const event = this.event({ amount, toMuxedId: customer?.muxedId ?? null });
    await this.ingest([event]);
    return event;
  }

  withdraw(
    customer: Customer,
    amount: bigint,
    options: { fee?: bigint; destination?: string; key?: string } = {},
  ): Promise<Withdrawal> {
    return this.db.tx((tx) =>
      requestWithdrawal(tx, this.tenant.id, {
        customerId: customer.id,
        asset: this.asset.id,
        amount,
        destination: options.destination ?? accountAddress(),
        idempotencyKey: options.key ?? randomBytes(8).toString('hex'),
        ...(options.fee !== undefined && { fee: options.fee }),
      }),
    );
  }

  /** Signs an attempt, as the withdrawal worker would: after the books were proven. */
  async attempt(withdrawal: Withdrawal, ttl = 60) {
    await this.reconcile();
    const attempt = await this.db.tx((tx) =>
      beginAttempt(tx, {
        withdrawal,
        tip: this.ledger,
        signedLedger: this.ledger,
        expirationLedger: this.ledger + ttl,
        func: 'func',
        auth: 'auth',
      }),
    );
    if (!attempt) throw new Error('attempt refused');
    return attempt;
  }

  /** The reconciler found that the events in the books are the ones on the chain. */
  async compared(through = this.ledger): Promise<void> {
    await this.db.query(
      'UPDATE event_audits SET ledger_seq = $2 WHERE asset_id = $1 AND ledger_seq < $2',
      [this.asset.id, through],
    );
  }

  /** Records a reconciliation at the tip. The chain agrees, or is off by `difference`. */
  async reconcile(difference = 0n, options: { forTheRecord?: boolean } = {}) {
    await this.compared();
    const total = await ledgerTotalAt(this.db, this.tenant.id, this.asset.id, this.ledger);
    const reading = { ledgerSeq: this.ledger, onChain: total + difference };
    return recordReconciliation(this.db, this.asset, reading, options);
  }

  /** Whether a payout may be signed, as far as proofs go. */
  backed(withdrawal: Withdrawal): Promise<boolean> {
    return isBacked(this.db, withdrawal, this.ledger);
  }

  /** Somebody has seen why payouts are stopped, and starts them again. */
  resume(
    options: { despiteMismatch?: boolean; despiteShortfall?: boolean } = {},
  ): Promise<boolean> {
    return this.db.tx(async (tx) => {
      const { withdrawalsPausedAt: seen } = await getTenant(tx, this.tenant.id);
      return resumeWithdrawals(tx, this.tenant.id, 'cli:ops', seen ?? new Date(), options);
    });
  }

  /** Gives up on a payout that the chain, at its tip, has not seen. The books are right. */
  async fail(withdrawal: { id: string }, code = 'x', message = code): Promise<Failing> {
    await this.reconcile(0n, { forTheRecord: false });
    return this.db.tx((tx) =>
      failWithdrawal(
        tx,
        withdrawal.id,
        { code, message },
        {
          unspentAt: this.ledger,
          signatureLedgers: 0,
        },
      ),
    );
  }

  /** The outflow event a landed attempt produces. */
  payoutEvent(
    withdrawal: Withdrawal,
    nonce: bigint,
    overrides: Partial<PoolEvent> = {},
  ): PoolEvent {
    return this.event({
      from: this.tenant.account,
      to: withdrawal.destinationBase,
      toMuxedId: parseAddress(withdrawal.destination).muxedId,
      amount: withdrawal.amount,
      spentNonces: [nonce],
      ...overrides,
    });
  }

  reload(withdrawal: Withdrawal): Promise<Withdrawal> {
    return getWithdrawal(this.db, this.tenant.id, withdrawal.id);
  }

  tenantNow(): Promise<Tenant> {
    return getTenant(this.db, this.tenant.id);
  }

  async outbox(): Promise<{ type: string; data: Record<string, unknown> }[]> {
    const { rows } = await this.db.query<{ event_type: string; payload: Record<string, unknown> }>(
      'SELECT event_type, payload FROM outbox WHERE tenant_id = $1 ORDER BY id',
      [this.tenant.id],
    );
    return rows.map((r) => ({ type: r.event_type, data: r.payload }));
  }
}
