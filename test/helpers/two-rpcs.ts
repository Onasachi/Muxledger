/**
 * A pool that is followed through one RPC and checked through another. The services are the
 * real ones.
 */
import { type Customer, customerBalances, type Database, type PoolEvent } from '@muxledger/core';
import type { Ingestor } from '@muxledger/ingestor';
import type { Reconciler } from '@muxledger/reconciler';
import { FakeRpc, ingestor, payouts, reconciler } from './fake-rpc.js';
import { Books } from './fixtures.js';

export type Queries = { query: Database['query'] };

export interface Scene {
  db: Database;
  b: Books;
  victim: Customer;
  thief: Customer;
  /** Says what happened. */
  honest: FakeRpc;
  /** Says what it is told to. */
  liar: FakeRpc;
  ingest: Ingestor;
  reconcile: Reconciler;
}

/** A pool that holds some of a victim's, proven. Events come from one RPC, balances from another. */
export async function scene(db: Database, victimHas = 1_000n): Promise<Scene> {
  // Workers take what is due, whoever's it is.
  await db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`);
  const b = await Books.create(db);
  const [victim, thief] = [await b.customer(), await b.customer()];
  const [honest, liar] = [FakeRpc.of(b), FakeRpc.of(b)];
  liar.operator = honest.operator;
  const ingest = ingestor(db, b.tenant, liar);
  const reconcile = reconciler(db, honest);
  const s: Scene = { db, b, victim, thief, honest, liar, ingest, reconcile };
  happens(s, b.event({ amount: victimHas, toMuxedId: victim.muxedId }));
  await ingest.pollOnce();
  const { status } = (await verdict(s))!;
  if (status !== 'ok') throw new Error(`the scene is ${status}`);
  return s;
}

/** Both RPCs know of it, and have reached its ledger. */
export function happens(s: Pick<Scene, 'b' | 'honest' | 'liar'>, ...events: PoolEvent[]): void {
  const { b, honest, liar } = s;
  for (const event of events) {
    for (const rpc of [honest, liar]) {
      rpc.events.push(event);
      for (const nonce of event.spentNonces ?? []) rpc.spent.add(nonce);
    }
    const change =
      (event.to === b.tenant.account ? event.amount : 0n) -
      (event.from === b.tenant.account ? event.amount : 0n);
    const before = honest.balance;
    honest.balance = () => before() + change;
  }
  passes(s, b.ledger);
}

/** Time passes, on the chain and for whoever measures how many ledgers can have closed. */
export function passes({ b, honest, liar }: Pick<Scene, 'b' | 'honest' | 'liar'>, to: number) {
  b.ledger = to;
  honest.ledger = to;
  liar.ledger = to;
}

export async function follows(s: Scene, ledgers: number): Promise<void> {
  for (const end = s.b.ledger + ledgers; s.b.ledger < end; ) {
    passes(s, Math.min(end, s.b.ledger + 20));
    await waited(s, '1 hour');
    await s.ingest.pollOnce();
  }
}

/** Since the tip of the chain was last seen to move. */
export const waited = ({ db, b }: Pick<Scene, 'db' | 'b'>, time: string) =>
  db.query(
    `UPDATE ingest_cursor SET advanced_at = advanced_at - $2::interval WHERE tenant_id = $1`,
    [b.tenant.id, time],
  );

/** The RPC takes it back, and everything else that it made up. */
export function isHonestAgain({ liar, honest }: Pick<Scene, 'liar' | 'honest'>): void {
  liar.events = [...honest.events];
}

/** What an RPC says about an event that did happen. */
export function saysOf(rpc: FakeRpc, event: PoolEvent, lie: Partial<PoolEvent>): void {
  rpc.events = rpc.events.map((e) => (e.id === event.id ? { ...e, ...lie } : e));
}

export const verdict = async ({ b, reconcile }: Pick<Scene, 'b' | 'reconcile'>) =>
  (await reconcile.reconcileTenant(b.tenant.id))[0];

/** What the events are that the reconciler complains about. */
export async function complaints(s: Scene): Promise<string[]> {
  const result = await verdict(s);
  if (result?.status !== 'mismatch') return [String(result?.status)];
  const events = (result.detail['events'] ?? []) as { what: string; event_id: string }[];
  return events.map((e) => `${e.what} ${e.event_id}`);
}

export const balanceOf = async ({ db, b }: Pick<Scene, 'db' | 'b'>, customer: Customer) =>
  (await customerBalances(db, b.tenant.id, customer.id))[0]!.balance;
export const availableOf = async ({ db, b }: Pick<Scene, 'db' | 'b'>, customer: Customer) =>
  (await customerBalances(db, b.tenant.id, customer.id))[0]!.available;

/** The worker looks at one payout, with the rights that it has. Returns how many it signed. */
export async function look(
  db: Database,
  s: Scene,
  id: string,
  options: Parameters<typeof payouts>[2] = {},
): Promise<number> {
  await s.db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`);
  await s.db.query(
    'UPDATE withdrawals SET next_attempt_at = now(), lease_until = NULL WHERE id = $1',
    [id],
  );
  const { worker, signed } = payouts(db, s.liar, { proof: s.honest, ...options });
  await worker.processOnce();
  return signed.length;
}

// ---------------------------------------------------------------- by hand

export async function insertEvent(
  tx: Queries,
  b: Books,
  e: PoolEvent,
  what: {
    status: string;
    customer?: string;
    withdrawal?: string;
    nonces?: bigint[];
    direction?: 'in' | 'out';
    id?: string;
  },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO chain_events
       (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index,
        token_c, asset_id, from_addr, to_addr, amount, to_muxed_id, closed_at, status, customer_id,
        withdrawal_id, spent_nonces, id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [
      b.tenant.id,
      e.id,
      what.direction ?? (e.from === b.tenant.account ? 'out' : 'in'),
      e.type,
      e.ledger,
      e.txHash,
      e.opIndex,
      e.eventIndex,
      e.token,
      b.asset.id,
      e.from,
      e.to,
      e.amount.toString(),
      e.toMuxedId?.toString() ?? null,
      e.closedAt,
      what.status,
      what.customer ?? null,
      what.withdrawal ?? null,
      what.nonces?.map(String) ?? null,
      what.id ?? null,
    ],
  );
  return rows[0]!.id;
}

export interface HandLeg {
  account: string;
  amount: bigint;
  reason: string;
  type: string;
  id: string;
  ledger?: number | null;
  txn?: string;
}

/** Entries of one transaction, whatever they say they are for. */
export async function insertLegs(tx: Queries, b: Books, legs: HandLeg[]): Promise<void> {
  const { rows } = await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id');
  for (const leg of legs) {
    await tx.query(
      `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                   ref_type, ref_id, ledger_seq)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)`,
      [
        b.tenant.id,
        leg.txn ?? rows[0]!.id,
        leg.account,
        leg.amount.toString(),
        leg.reason,
        leg.type,
        leg.id,
        leg.ledger ?? null,
      ],
    );
  }
}

export async function accountsOf({ db, b }: Pick<Scene, 'db' | 'b'>) {
  const { rows } = await db.query<{ id: string; kind: string; customer_id: string | null }>(
    'SELECT id, kind, customer_id FROM ledger_accounts WHERE tenant_id = $1',
    [b.tenant.id],
  );
  const find = (kind: string) => rows.find((r) => r.kind === kind)?.id;
  return {
    world: find('world')!,
    suspense: find('suspense')!,
    fees: find('fees'),
    of: (c: Customer) => rows.find((r) => r.customer_id === c.id)!.id,
  };
}
