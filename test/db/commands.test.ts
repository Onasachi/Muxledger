/**
 * Commands that correct what an RPC got wrong, as an operator runs them: with one RPC that events
 * come from, another one that is asked what is true, and one that has everything there ever was.
 */
import {
  type Database,
  getBookedEvent,
  ledgerSink,
  MAX_APART,
  type PoolEvent,
  requestWithdrawal,
  transfer,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { Reconciler } from '@muxledger/reconciler';
import {
  balanceEventFilters,
  endOfLedgerCursor,
  formatEventId,
  LedgerMetaSource,
  RpcEventSource,
} from '@muxledger/stellar';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import * as ops from '../../apps/muxledger/src/commands/ops.js';
import type { Command } from '../../apps/muxledger/src/commands/shared.js';
import { asRole, createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc } from '../helpers/fake-rpc.js';
import { accountAddress, another } from '../helpers/fixtures.js';
import { serveRpc } from '../helpers/http-rpc.js';
import {
  availableOf,
  balanceOf,
  follows,
  happens,
  isHonestAgain,
  look,
  passes,
  type Scene,
  saysOf,
  scene,
  verdict,
  waited,
} from '../helpers/two-rpcs.js';

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;
let url: string;

beforeAll(async () => {
  ({ db, as, drop, url } = await createDatabase(inject('databaseUrl')));
});
afterAll(() => drop());

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of open.splice(0)) await close();
});

/** A scene, and the environment that somebody at the command line has in it. */
async function operated(options: { archive?: boolean } = {}) {
  const s = await scene(db);
  const archive = FakeRpc.of(s.b);
  const env: Record<string, string> = {
    DATABASE_URL: asRole(url, 'muxledger_app'),
    STELLAR_NETWORK_PASSPHRASE: s.honest.passphrase,
  };
  const rpcs: Record<string, FakeRpc> = {
    STELLAR_RPC_URL: s.liar,
    RECONCILE_RPC_URL: s.honest,
    ...(options.archive && { BACKFILL_RPC_URL: archive, RECONCILE_BACKFILL_RPC_URL: archive }),
  };
  for (const [name, rpc] of Object.entries(rpcs)) {
    const { url: address, close } = await serveRpc(rpc);
    open.push(close);
    env[name] = address;
  }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

  /** What the command prints, or why it refuses. */
  const run = async (command: Command, ...argv: string[]): Promise<string> => {
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(line));
    try {
      await command([s.b.tenant.account, ...argv]);
      return printed.join('\n');
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    } finally {
      log.mockRestore();
    }
  };
  const undo = (e: PoolEvent, ...more: string[]) =>
    run(ops.eventVoid, e.id, '--direction', directionOf(s, e), '--reason', 'INC', ...more);
  const reinstate = (e: PoolEvent, ...more: string[]) =>
    run(ops.eventReinstate, e.id, '--direction', directionOf(s, e), '--reason', 'INC', ...more);
  const rewind = (to: number) => run(ops.rewind, '--to-ledger', String(to), '--reason', 'INC');
  const status = async (e: PoolEvent) =>
    (await getBookedEvent(db, s.b.tenant.id, e.id, directionOf(s, e)))?.status;
  return { s, archive, run, undo, reinstate, rewind, status };
}

const directionOf = (s: Scene, e: PoolEvent) => (e.to === s.b.tenant.account ? 'in' : 'out');

/** Goes on until this has happened, and is seen. */
async function seen(s: Scene, ...events: PoolEvent[]) {
  happens(s, ...events);
  await waited(s, '1 hour');
  await s.ingest.pollOnce();
}

/** Only one of the two says so. */
async function claimed(s: Scene, ...events: PoolEvent[]) {
  s.liar.events.push(...events);
  passes(s, s.b.ledger);
  await waited(s, '1 hour');
  await s.ingest.pollOnce();
}

describe('event void', () => {
  it('undoes what the chain does not have, and nothing else', async () => {
    const { s, undo, status } = await operated();
    const { b, victim, thief } = s;
    const real = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    await seen(s, real);
    expect(await undo(real)).toBe('refused: the chain has this event, so it cannot be undone');
    expect(await status(real)).toBe('credited');

    const lie = b.event({ amount: 70n, toMuxedId: thief.muxedId });
    await claimed(s, lie);
    expect(JSON.parse(await undo(lie))).toEqual({
      event_id: lie.id,
      taken_from_customer: '70',
      moved_to_suspense: '0',
    });
    expect(await undo(lie)).toBe('refused: this event was undone before');
    expect(await undo({ ...lie, id: 'x' })).toBe('refused: no such event');
    expect(await status(lie)).toBe('void');
  });

  it.each<[string, Partial<PoolEvent>]>([
    ['somebody else’s', { toMuxedId: null }],
    ['of another amount', { amount: 6n }],
    ['from somebody else', { from: accountAddress() }],
    ['of another transaction', { txHash: 'ab'.repeat(32) }],
  ])('says that there is something else, if it is %s', async (_, lie) => {
    const { s, undo, rewind, status } = await operated();
    const { b, victim } = s;
    const real = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, real);
    saysOf(s.liar, real, lie);
    await waited(s, '1 hour');
    await s.ingest.pollOnce();
    const notes = [
      `the chain has something else there; rewind to ledger ${real.ledger - 1} to book it`,
    ];
    expect(JSON.parse(await undo(real))).toMatchObject({ notes });
    isHonestAgain(s);
    expect(JSON.parse(await rewind(real.ledger - 1))).toMatchObject({ to_ledger: real.ledger - 1 });
    await s.ingest.pollOnce();
    expect(await status(real)).toBe('credited');
    expect(await balanceOf(s, victim)).toBe(1_005n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('says who is not paid any more, and that nothing is', async () => {
    const { s, undo, run } = await operated();
    const { b, thief } = s;
    const friend = await b.customer();
    const lie = b.event({ amount: 70n, toMuxedId: thief.muxedId });
    await claimed(s, lie);
    await as('api').tx((tx) =>
      transfer(tx, b.tenant.id, { from: thief.id, to: friend.id, asset: b.asset.id, amount: 50n }),
    );
    const w = await b.withdraw(thief, 20n);
    expect(JSON.parse(await undo(lie))).toEqual({
      event_id: lie.id,
      taken_from_customer: '0',
      moved_to_suspense: '-70',
      payouts_without_money: [w.id],
      notes: [expect.stringContaining('cancel them with withdrawal fail')],
    });
    expect((await b.tenantNow()).withdrawalsPausedReason).toContain('70 of it had been spent');
    expect(JSON.parse(await run(ops.eventOwed))).toEqual([
      expect.objectContaining({ customerId: thief.id, owed: '70' }),
    ]);
  });

  it('opens a payout again', async () => {
    const { s, undo } = await operated();
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const lie = b.payoutEvent(await b.reload(w), w.nonce);
    await claimed(s, lie);
    expect(JSON.parse(await undo(lie))).toEqual({
      event_id: lie.id,
      taken_from_customer: '0',
      moved_to_suspense: '0',
      reopened: w.id,
      notes: [expect.stringContaining('its payout is open again')],
    });
    expect((await b.reload(w)).status).toBe('submitted');
  });

  it('books a payout as what it was really made in', async () => {
    const { s, undo } = await operated();
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const lie = b.payoutEvent(await b.reload(w), w.nonce);
    await claimed(s, lie);
    const real = b.payoutEvent(w, w.nonce);
    await seen(s, real);
    expect(JSON.parse(await undo(lie))).toMatchObject({
      reopened: w.id,
      notes: [`its payout was made in event ${real.id}, which is booked as that now`],
    });
    expect(await b.reload(w)).toMatchObject({ status: 'confirmed', txHash: real.txHash });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('does not wait for a ledger that will never come', async () => {
    const { s, undo, status } = await operated();
    const { b, thief, honest, liar } = s;
    const now = b.ledger;
    const ahead = (by: number): PoolEvent => ({
      ...b.event({ amount: 7n, toMuxedId: thief.muxedId }),
      ledger: now + by,
      id: formatEventId({ ledger: now + by, tx: 1, op: 0, event: 0 }),
    });
    const [soon, never] = [ahead(MAX_APART), ahead(MAX_APART + 1)];
    await waited(s, '1 day');
    liar.events.push(soon, never);
    liar.ledger = never.ledger;
    await s.ingest.pollOnce();
    b.ledger = now;
    expect(await status(never)).toBe('credited');
    // That one may be, as far as this RPC knows.
    expect(await undo(soon)).toContain(`RPC is at ledger ${now}`);
    // If it is not stuck.
    honest.ageMs = 10 * 60_000;
    expect(await undo(never)).toBe(`refused: RECONCILE_RPC_URL is stuck at ledger ${now}`);
    honest.ageMs = 1_000;
    expect(JSON.parse(await undo(never))).toMatchObject({ taken_from_customer: '7' });
  });
});

describe('what no RPC has any more', () => {
  /** Two days ago, and both have forgotten that. */
  async function old(options: { archive?: boolean } = {}) {
    const o = await operated(options);
    const { s, archive } = o;
    const { b, victim, honest, liar } = s;
    const w = await b.withdraw(victim, 40n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const paid = b.payoutEvent(await b.reload(w), w.nonce);
    const real = b.event({ amount: 500n, toMuxedId: victim.muxedId });
    await seen(s, paid, real);
    await follows(s, 50);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    archive.events = [...honest.events];
    archive.ledger = b.ledger + 10;
    for (const rpc of [honest, liar]) rpc.oldest = real.ledger + 20;
    return { ...o, w, paid, real };
  }

  it('takes somebody’s word', async () => {
    const { undo, reinstate, rewind, real, paid, status } = await old();
    const unknown = `RECONCILE_RPC_URL does not have ledger ${real.ledger} any more`;
    expect(await undo(real)).toContain(unknown);
    expect(await status(real)).toBe('credited');
    expect(JSON.parse(await undo(real, '--unverified', 'yes'))).toMatchObject({
      taken_from_customer: '500',
    });
    expect(await reinstate(real)).toContain(unknown);
    expect(await reinstate(paid, '--unverified', 'yes')).toBe(
      'refused: this event is booked as settled',
    );
    expect(JSON.parse(await reinstate(real, '--unverified', 'yes'))).toMatchObject({
      note: `rewind to ledger ${real.ledger - 1} to book it`,
    });
    expect(await rewind(real.ledger - 1)).toContain('set BACKFILL_RPC_URL');
  });

  it('is asked of an archive, if there is one', async () => {
    const { s, archive, undo, reinstate, rewind, real, paid, w, status } = await old({
      archive: true,
    });
    const { b, victim } = s;
    for (const e of [real, paid]) {
      expect(await undo(e)).toBe('refused: the chain has this event, so it cannot be undone');
      expect(await undo(e, '--unverified', 'yes')).toContain(e.id);
      expect(await status(e)).toBe('void');
    }
    expect(await b.reload(w)).toMatchObject({ status: 'submitted' });
    // Somebody else says that the archive is wrong, and it is not.
    const right = archive.events;
    archive.events = archive.events.map((e) =>
      e.id === paid.id ? { ...e, spentNonces: [5n] } : { ...e, amount: e.amount + 1n },
    );
    for (const e of [real, paid]) {
      expect(await reinstate(e)).toBe(
        'refused: the chain does not have this event as it was booked',
      );
    }
    archive.events = right;
    for (const e of [real, paid]) {
      expect(JSON.parse(await reinstate(e))).toMatchObject({ event_id: e.id });
      expect(await reinstate(e)).toContain(e.id);
    }
    expect(JSON.parse(await rewind(paid.ledger - 1))).not.toHaveProperty('note');
    // The ingestor and the reconciler, as they run when there is an archive.
    const whole = new LedgerMetaSource({ rpc: archive.client });
    const ingest = new Ingestor({
      source: new RpcEventSource({ rpc: s.liar.client }),
      backfill: whole,
      sink: ledgerSink(as('ingestor'), b.tenant.id),
    });
    const reconcile = new Reconciler({
      db: as('reconciler'),
      rpc: s.honest.client,
      networkPassphrase: s.honest.passphrase,
      logger: { info() {}, warn() {}, error() {} },
      catchUpMs: 0,
    });
    for (let i = 0; i < 5; i++) await ingest.pollOnce();
    expect([await status(real), await status(paid)]).toEqual(['credited', 'settled']);
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(await balanceOf(s, victim)).toBe(1_460n);
    // Without one it does not know, and nothing is paid.
    await reconcile.reconcileTenant(b.tenant.id).catch(() => {});
    expect((await verdict({ ...s, reconcile }).catch(() => null))?.status).not.toBe('ok');
    const informed = new Reconciler({
      db: as('reconciler'),
      rpc: s.honest.client,
      archive: whole,
      networkPassphrase: s.honest.passphrase,
      logger: { info() {}, warn() {}, error() {} },
      catchUpMs: 0,
    });
    expect((await informed.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'ok' });
  });

  it('is read from whole ledgers as it is from events', async () => {
    const s = await scene(db);
    const { b, honest } = s;
    const first = b.event({ amount: 5n, toMuxedId: 7n });
    const second = { ...another(first), amount: 8n, toMuxedId: null };
    const out = { from: b.tenant.account, to: accountAddress(), amount: 3n };
    const spent = b.event({ ...out, spentNonces: [11n, 12n] });
    happens(s, first, second, spent);
    const filters = balanceEventFilters(b.tenant.account, [b.asset.contract]);
    const start = endOfLedgerCursor(first.ledger - 1);
    const one = await new RpcEventSource({ rpc: honest.client }).read(start, filters);
    const whole = new LedgerMetaSource({ rpc: honest.client });
    const two = await whole.read(start, filters);
    const plain = (list: typeof one.events) =>
      list.map((e) => ({
        ...e,
        topics: e.topics.map((t) => t.toXdr('base64')),
        data: e.data.toXdr('base64'),
      }));
    expect(two.events).toHaveLength(3);
    expect(plain(two.events)).toEqual(plain(one.events));
    expect(await whole.spentNonces(spent.txHash, spent.ledger, b.tenant.account)).toEqual([
      11n,
      12n,
    ]);
  });
});

describe('a payout that was made, and booked as something else', () => {
  it('is booked as what it is, if the chain has it', async () => {
    const { s, run, undo } = await operated();
    const { b, victim, honest } = s;
    const settle = (e: PoolEvent, ...more: string[]) =>
      run(ops.eventSettle, e.id, '--reason', 'INC', ...more);
    const fail = (id: string) => run(ops.withdrawalFail, id, '--reason', 'x');
    const unpaid = (id: string) => run(ops.withdrawalUnpaid, id, '--reason', 'x');
    // Paid by a database that was lost, and asked for again while that is read.
    const { w, paid } = await db.tx(async (tx) => {
      const again = await requestWithdrawal(tx, b.tenant.id, {
        customerId: victim.id,
        asset: b.asset.id,
        amount: 600n,
        destination: accountAddress(),
        idempotencyKey: 'order-1',
      });
      const event = b.payoutEvent(again, again.nonce);
      await seen(s, event);
      return { w: again, paid: event };
    });
    expect((await b.reload(w)).status).toBe('pending');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const hint = `event settle <tenant> ${paid.id}`;
    expect(await fail(w.id)).toContain(hint);
    expect(await unpaid(w.id)).toContain('has no signature out');
    expect(await settle({ ...paid, id: 'x' })).toBe('refused: no such event');

    const other = b.event({ from: b.tenant.account, to: accountAddress(), amount: 600n });
    await claimed(s, { ...other, spentNonces: [w.nonce] });
    expect(await fail(w.id)).toContain(hint);
    expect(await settle(other)).toBe(
      'refused: the chain does not have this event as it was booked',
    );
    expect(await settle(other, '--unverified', 'yes')).toBe(
      'refused: this event is not a payout that is open',
    );
    isHonestAgain(s);
    expect(await undo(other)).toContain(other.id);
    expect(await settle(other, '--unverified', 'yes')).toBe(
      'refused: this event is booked as void',
    );
    expect(JSON.parse(await settle(paid))).toEqual({ event_id: paid.id, settled: w.id });
    expect(await settle(paid)).toBe('refused: this event is booked as settled');
    expect(await b.reload(w)).toMatchObject({ status: 'confirmed', txHash: paid.txHash });
    expect(await fail(w.id)).toBe('refused: this payout is confirmed');
    expect(await availableOf(s, victim)).toBe(400n);
    passes(s, b.ledger + 1);
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(honest.spent.has(w.nonce)).toBe(true);
  });
});

describe('withdrawal fail', () => {
  it('gives up on what was not made, and says why not otherwise', async () => {
    const { s, run } = await operated();
    const { b, victim, honest, liar } = s;
    const fail = (id: string) => run(ops.withdrawalFail, id, '--reason', 'x');
    const w = await b.withdraw(victim, 10n);
    // Nobody has compared the books for long.
    for (let i = 0; i < 6; i++) await follows(s, 20);
    expect(await fail(w.id)).toContain('have not been found to match the chain lately');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // The chain knows of it, and ingestion does not.
    honest.spent.add(w.nonce);
    expect(await fail(w.id)).toContain('the chain says that this payout was made');
    honest.spent.delete(w.nonce);
    // Ingestion was far behind, so there may be a signature that was forgotten.
    const behind = b.ledger;
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, behind],
    );
    const until = behind + 60 + MAX_APART;
    expect(await fail(w.id)).toContain(`can be valid until ledger ${until}`);
    while (b.ledger < until) await follows(s, Math.min(20, until - b.ledger));
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await fail(w.id)).toBe('cancelled');
    expect(await b.reload(w)).toMatchObject({ status: 'failed', errorCode: 'cancelled' });
    expect(await fail(w.id)).toBe('refused: this payout is failed');
    expect(await availableOf(s, victim)).toBe(1_000n);

    const signed = await b.withdraw(victim, 20n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, signed.id)).toBe(1);
    expect(await fail(signed.id)).toContain('is signed and can still happen');
    expect(liar.events).toEqual(honest.events);
  });
});

describe('withdrawal unpaid', () => {
  it('takes somebody’s word for what nobody can be asked, and not for more', async () => {
    const { s, run } = await operated();
    const { b, victim, honest } = s;
    const unpaid = (id: string, ...more: string[]) =>
      run(ops.withdrawalUnpaid, id, '--reason', 'not on the explorer', ...more);
    const w = await b.withdraw(victim, 30n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    expect(await unpaid(w.id)).toContain('its signature has not expired');
    for (let i = 0; i < 4; i++) await follows(s, 20);
    expect(await unpaid(w.id)).toContain('have not been found to match the chain since');
    honest.spent.add(w.nonce);
    expect(await unpaid(w.id)).toContain('the chain says that this payout was made');
    honest.spent.delete(w.nonce);
    // Something took the same to the same place, and something else used its signature.
    const out = { from: b.tenant.account, amount: 30n };
    const like = b.event({ ...out, to: w.destinationBase, spentNonces: [5n] });
    const used = b.event({ ...out, to: accountAddress(), spentNonces: [w.nonce] });
    await seen(s, like, used);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // (The attempt was signed before either.)
    expect(await unpaid(w.id)).toContain(`its signature was used in event ${used.id}`);
    expect(await unpaid(w.id, '--despite', used.id)).toContain(
      `event ${like.id} took the same amount to the same place`,
    );
    expect(await unpaid(w.id, '--despite', used.id, '--despite', like.id)).toContain(
      'its signature is written off',
    );
    expect((await b.reload(w)).status).toBe('pending');
    // It cannot be made any more.
    expect(await b.resume({ despiteShortfall: true })).toBe(true);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect(await b.reload(w)).toMatchObject({ status: 'failed', errorCode: 'already_paid' });
  });
});
