/**
 * Commands that correct what an RPC got wrong, as an operator runs them: with one RPC that events
 * come from, another one that is asked what is true, and one that has everything there ever was.
 */
import {
  adjust,
  type Database,
  failWithdrawal,
  getBookedEvent,
  ledgerSink,
  ledgerTotalAt,
  listAssets,
  listLosses,
  listUnexpectedOutflows,
  MAX_APART,
  nonceKeyOf,
  type PoolEvent,
  pinNetwork,
  requestWithdrawal,
  transfer,
  type Withdrawal,
} from '@muxledger/core';
import { Ingestor } from '@muxledger/ingestor';
import { Reconciler } from '@muxledger/reconciler';
import {
  assetContractId,
  balanceEventFilters,
  endOfLedgerCursor,
  formatEventId,
  LedgerMetaSource,
  parseAsset,
  payoutNonce,
  RpcEventSource,
} from '@muxledger/stellar';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import * as ops from '../../apps/muxledger/src/commands/ops.js';
import type { Command } from '../../apps/muxledger/src/commands/shared.js';
import * as tenants from '../../apps/muxledger/src/commands/tenants.js';
import { asRole, createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books, contractId } from '../helpers/fixtures.js';
import { serveRpc } from '../helpers/http-rpc.js';
import {
  availableOf,
  balanceOf,
  follows,
  happens,
  isHonestAgain,
  look,
  notRead,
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
  const created = await createDatabase(inject('databaseUrl'));
  ({ db, as, drop, url } = created);
  await pinNetwork(created.owner, new FakeRpc('', '').passphrase);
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
    expect(JSON.parse(await run(ops.eventLosses))).toEqual([
      expect.objectContaining({ eventId: lie.id, customerId: thief.id, short: '70' }),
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

describe('what somebody says', () => {
  it('is not longer than what can be written down', async () => {
    const { s, run } = await operated();
    const pause = (reason: string) => run(tenants.withdrawalsPause, '--reason', reason);
    expect(await pause('x'.repeat(2_001))).toContain('--reason is longer than 2000 characters');
    expect(await pause('😀'.repeat(1_000))).toBe('paused');
    expect((await s.b.tenantNow()).withdrawalsPausedReason).not.toBeNull();
    const many = Array.from({ length: 3 }, () => ['--despite', 'x'.repeat(2_001)]).flat();
    expect(await run(ops.withdrawalFail, 'x', '--reason', 'x', ...many)).toContain('--despite');
  });
});

describe('event void-all', () => {
  it('undoes what nobody could go through one by one, if somebody says so', async () => {
    const { s, run, rewind } = await operated();
    const { b, victim, thief, honest, liar } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const w = await b.withdraw(victim, 100n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const real = [b.event({ amount: 7n, toMuxedId: victim.muxedId })];
    await seen(s, ...real);
    // Events, outflows, a payout, and a deposit of somebody else's.
    const made = Array.from({ length: 40 }, () =>
      b.event({ amount: 10n, toMuxedId: thief.muxedId }),
    );
    const strays = Array.from({ length: 3 }, () => b.event({ amount: 10n }));
    const thefts = Array.from({ length: 3 }, () =>
      b.event({ from: b.tenant.account, to: accountAddress(), amount: 10n, spentNonces: [] }),
    );
    const paid = b.payoutEvent(w, w.nonce);
    const theirs = b.event({ amount: 50n, toMuxedId: victim.muxedId });
    happens(s, theirs);
    saysOf(liar, theirs, { toMuxedId: thief.muxedId });
    await claimed(s, ...made, ...strays, ...thefts, paid);
    expect(await verdict(s)).toMatchObject({ status: 'mismatch' });
    const all = (...more: string[]) =>
      run(ops.eventVoidAll, '--asset', 'USDC', '--reason', 'INC', ...more);
    expect(await all()).toContain('does not have 48 events that are booked');
    expect(await balanceOf(s, thief)).toBe(450n);
    isHonestAgain(s);
    const said = JSON.parse(await all('--yes', 'yes'));
    expect(said).toMatchObject({ undone: 48, note: expect.stringContaining('rewind to ledger') });
    expect(await balanceOf(s, thief)).toBe(0n);
    expect((await b.reload(w)).status).toBe('submitted');
    await rewind(theirs.ledger - 1);
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await balanceOf(s, victim)).toBe(1_057n);
    expect(JSON.parse(await all('--yes', 'yes'))).toEqual({ undone: 0 });
    // Nothing is undone on the word of somebody who cannot say.
    honest.ageMs = 600_000;
    expect(await all('--yes', 'yes')).toContain('cannot compare with the chain');
  });

  it('undoes what is true, if the second RPC is wrong, and that can be taken back', async () => {
    const { s, run, rewind } = await operated();
    const { b, victim, thief, honest, liar } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const friend = await b.customer();
    const real = Array.from({ length: 12 }, () =>
      b.event({ amount: 10n, toMuxedId: thief.muxedId }),
    );
    const theft = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 4n,
      spentNonces: [],
    });
    await seen(s, ...real, theft);
    const made = b.event({ amount: 7n, toMuxedId: thief.muxedId });
    await claimed(s, made);
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, {
        from: thief.id,
        to: friend.id,
        asset: b.asset.id,
        amount: 50n,
      }),
    );
    // It is the one that is asked which has lost something.
    const events = honest.events.splice(0);
    const all = (command: Command, ...more: string[]) =>
      run(command, '--asset', 'USDC', '--reason', 'INC', ...more);
    expect(JSON.parse(await all(ops.eventVoidAll, '--yes', 'yes'))).toMatchObject({ undone: 14 });
    expect(await balanceOf(s, thief)).toBe(0n);
    honest.events.push(...events);
    // All of it comes back, but for what never was.
    const said = JSON.parse(await all(ops.eventReinstateAll));
    expect(said).toMatchObject({
      reinstated: 13,
      note: expect.stringContaining('rewind to ledger'),
    });
    expect(JSON.parse(await all(ops.eventReinstateAll))).toEqual({ reinstated: 0 });
    isHonestAgain(s);
    await rewind(Number(/ledger (\d+)/.exec(said.note)![1]));
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await balanceOf(s, victim)).toBe(1_000n);
    expect(await balanceOf(s, friend)).toBe(50n);
    // What they had spent is taken to be what was made up, which they owe.
    expect(await balanceOf(s, thief)).toBe(77n);
    const losses = await listLosses(db, b.tenant.id);
    expect(losses.map((l) => [l.eventId, l.short, l.owed])).toEqual([
      [made.id, 7n, 7n],
      [theft.id, 4n, 0n],
    ]);
    void liar;
  });

  it('undoes as much as was planted', async () => {
    const { s, run } = await operated();
    const { b } = s;
    const planted = 1_100;
    const event = b.event({ amount: 1n });
    await as('ingestor').query(
      `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
         op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, closed_at, status)
       SELECT $1, split_part($2, '-', 1) || '-' || lpad(g::text, 10, '0'), 'in', 'transfer', $3,
              'planted ' || g, 0, g, $4, $5, 'G', $6, 0, now(), 'ignored'
         FROM generate_series(1, $7::int) g`,
      [
        ...[b.tenant.id, event.id, event.ledger, b.asset.contract, b.asset.id, b.tenant.account],
        planted,
      ],
    );
    passes(s, b.ledger + 1);
    await s.ingest.pollOnce();
    const all = run(ops.eventVoidAll, '--asset', 'USDC', '--reason', 'INC', '--yes', 'yes');
    expect(JSON.parse(await all)).toMatchObject({ undone: planted });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  }, 120_000);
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

describe('withdrawal fail --despite', () => {
  it('gives up on a payout that something looks like, if somebody says that it is not', async () => {
    const { s, run } = await operated();
    const { b, victim, honest } = s;
    const cold = accountAddress();
    // Asked for at the moment at which an admin moves as much to the same place.
    const { w, sweep } = await db.tx(async (tx) => {
      const again = await requestWithdrawal(tx, b.tenant.id, {
        customerId: victim.id,
        asset: b.asset.id,
        amount: 300n,
        destination: cold,
        idempotencyKey: 'order-2',
      });
      const event = b.payoutEvent(again, again.nonce);
      await seen(s, event);
      return { w: again, sweep: event };
    });
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    honest.spent.clear();
    const fail = (...more: string[]) => run(ops.withdrawalFail, w.id, '--reason', 'x', ...more);
    expect(await fail()).toContain(`add --despite ${sweep.id}`);
    expect(await fail('--despite', 'x')).toContain(`add --despite ${sweep.id}`);
    expect(await fail('--despite', sweep.id)).toBe('cancelled');
    expect(await availableOf(s, victim)).toBe(1_000n);
    const { rows } = await db.query<{ detail: object }>(
      `SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'withdrawal.cancelled'`,
      [b.tenant.id],
    );
    expect(rows).toEqual([{ detail: { reason: 'x', despite: [sweep.id] } }]);
  });
});

describe('what an outflow spent', () => {
  /** An admin moves 300 to a cold wallet, where a customer has asked to be paid 300. */
  async function swept(options: { archive?: boolean }) {
    const o = await operated(options);
    const { s, archive } = o;
    const { b, victim, liar, honest } = s;
    const cold = accountAddress();
    const w = await b.withdraw(victim, 300n, { destination: cold });
    await verdict(s);
    /** One RPC says that it spent the nonce of the payout. */
    const sweep = async () => {
      const event = b.event({
        from: b.tenant.account,
        to: cold,
        amount: 300n,
        spentNonces: [4711n],
      });
      happens(s, event);
      saysOf(liar, event, { spentNonces: [w.nonce] });
      await s.ingest.pollOnce();
      // The second one has the event, and not its transaction any more.
      honest.forgotten.add(event.txHash);
      archive.events = [...honest.events];
      archive.ledger = b.ledger;
      return event;
    };
    return { ...o, s, b, w, sweep };
  }

  it('is asked of the chain before it is taken for a payout', async () => {
    const { s, b, w, sweep, undo } = await swept({ archive: true });
    // It is said that the payout was made, and then that the sweep spent its nonce.
    const fake = b.payoutEvent(w, w.nonce);
    await claimed(s, fake);
    const event = await sweep();
    isHonestAgain(s);
    expect(JSON.parse(await undo(fake))).toMatchObject({
      reopened: w.id,
      notes: [
        expect.stringContaining(`event ${event.id} looks like this payout, but`),
        expect.stringContaining('its payout is open again'),
      ],
    });
    expect((await b.reload(w)).status).toBe('pending');
    expect(JSON.parse(await undo(event))).toMatchObject({ event_id: event.id });
  });

  it('may have been forgotten, which is no reason not to undo what was made up', async () => {
    const { s, b, w, sweep, undo } = await swept({});
    const fake = b.payoutEvent(w, w.nonce);
    await claimed(s, fake);
    const event = await sweep();
    isHonestAgain(s);
    s.honest.oldest = event.ledger + 1;
    passes(s, b.ledger + 5);
    expect(JSON.parse(await undo(fake, '--unverified', 'yes'))).toMatchObject({
      reopened: w.id,
      notes: [
        expect.stringContaining(`event ${event.id} looks like this payout, but`),
        expect.stringContaining('its payout is open again'),
      ],
    });
    expect((await b.reload(w)).status).toBe('pending');
  });

  it('is part of what an event is', async () => {
    const { s, b, w, sweep, undo } = await swept({ archive: true });
    const event = await sweep();
    expect((await b.reload(w)).status).toBe('confirmed');
    isHonestAgain(s);
    expect(JSON.parse(await undo(event))).toMatchObject({ reopened: w.id });
  });

  it('has to be known, or said', async () => {
    const { s, b, w, sweep, undo, reinstate, run } = await swept({});
    const event = await sweep();
    isHonestAgain(s);
    const unknown = 'nobody can say any more what it spent';
    expect(await undo(event)).toContain(unknown);
    expect((await b.reload(w)).status).toBe('confirmed');
    expect(JSON.parse(await undo(event, '--unverified', 'yes'))).toMatchObject({
      reopened: w.id,
    });
    expect(await reinstate(event)).toContain('does not have this event as it was booked');
    expect(await run(ops.eventSettle, event.id, '--reason', 'x')).toContain(unknown);
  });
});

describe('asset add', () => {
  /** A pool of another asset than the one that is listed. */
  async function unlisted(options: { archive?: boolean } = {}) {
    const o = await operated(options);
    const { s, archive } = o;
    const { b, victim, honest, liar } = s;
    const issuer = accountAddress();
    const asset = `EURC:${issuer}`;
    const token = assetContractId(parseAsset(asset), honest.passphrase);
    for (const rpc of [honest, liar]) rpc.filters = true;
    let balance = 0n;
    for (const rpc of [honest, liar, archive]) rpc.balance = () => balance;
    const happened = (e: Partial<PoolEvent> & { amount: bigint }) => {
      const event = { ...b.event(e), token, asset };
      for (const rpc of [honest, liar, archive]) {
        rpc.events.push(event);
        rpc.ledger = b.ledger;
      }
      balance += event.to === b.tenant.account ? event.amount : -event.amount;
      return event;
    };
    const add = (...more: string[]) => o.run(tenants.assetAdd, asset, ...more);
    const read = async () => {
      passes(s, b.ledger + 1);
      await waited(s, '30 days');
      await s.ingest.pollOnce();
    };
    return { ...o, b, victim, asset, happened, add, read, balance: () => balance };
  }

  it('books what is there, if nothing was paid before', async () => {
    const { b, add, happened } = await unlisted();
    happened({ amount: 500n });
    // An admin took some of it. That is in the balance.
    happened({ from: b.tenant.account, to: accountAddress(), amount: 100n, spentNonces: [] });
    expect(JSON.parse(await add())).toMatchObject({
      opening_balance: '400',
      opening_ledger: b.ledger,
    });
  });

  it('does not forget what a lost database has paid', async () => {
    const { s, b, victim, add, happened, read, balance } = await unlisted();
    const { honest } = s;
    happened({ amount: 900n, toMuxedId: victim.muxedId });
    // What has been lost: the asset, a deposit, and a payout with a key.
    const { rows } = await db.query<{ nonce_key: Buffer }>(
      'SELECT nonce_key FROM tenants WHERE id = $1',
      [b.tenant.id],
    );
    const nonce = payoutNonce(rows[0]!.nonce_key, b.tenant.account, 'payout-1');
    const destination = accountAddress();
    const before = b.ledger;
    const paid = happened({
      from: b.tenant.account,
      to: destination,
      amount: 600n,
      spentNonces: [nonce],
    });
    // The chain forgets the nonce meanwhile.
    passes(s, b.ledger + 40);
    const refused = await add();
    expect(refused).toContain(`last in ledger ${paid.ledger}, in ${paid.txHash}`);
    expect(refused).toContain('--as-of');
    // If nobody knows what it spent any more, it may have been a payout.
    honest.forgotten.add(paid.txHash);
    expect(await add()).toContain(`last in ledger ${paid.ledger}`);
    honest.forgotten.delete(paid.txHash);

    expect(await add('--as-of', String(b.ledger + 1))).toContain('the chain is at ledger');
    expect(await add('--as-of', 'x')).toContain('must be a ledger number');
    expect(JSON.parse(await add('--as-of', String(before)))).toMatchObject({
      opening_balance: '900',
      opening_ledger: before,
    });
    await read();
    expect(
      (await listUnexpectedOutflows(db, b.tenant.id, { limit: 5 })).map((o) => o.eventId),
    ).toEqual([paid.id]);
    const [euro] = (await listAssets(db, b.tenant.id)).filter((a) => a.code === 'EURC');
    expect(await ledgerTotalAt(db, b.tenant.id, euro!.id, b.ledger)).toBe(balance());
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'EURC',
        from: 'suspense',
        to: victim.id,
        amount: 900n,
        reason: 'restore',
        actor: 'cli:ops',
      }),
    );
    // Repeated, it is known to have been made.
    expect(await b.resume({ despiteShortfall: true })).toBe(true);
    await expect(
      db.tx((tx) =>
        requestWithdrawal(tx, b.tenant.id, {
          customerId: victim.id,
          asset: 'EURC',
          amount: 600n,
          destination,
          idempotencyKey: 'payout-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'already_paid' });
  });

  it('reads what nobody but an archive has, and refuses without one', async () => {
    const without = await unlisted();
    without.happened({ amount: 500n });
    passes(without.s, without.b.ledger + 100);
    for (const rpc of [without.s.honest, without.s.liar]) rpc.oldest = without.b.ledger - 10;
    expect(await without.add('--as-of', '1001')).toContain('set RECONCILE_BACKFILL_RPC_URL');

    const { s, b, add, happened, archive } = await unlisted({ archive: true });
    const before = b.ledger;
    happened({ amount: 500n });
    happened({ from: b.tenant.account, to: accountAddress(), amount: 30n, spentNonces: [5n] });
    passes(s, b.ledger + 100);
    archive.ledger = b.ledger;
    for (const rpc of [s.honest, s.liar]) rpc.oldest = b.ledger - 50;
    happened({ amount: 7n });
    expect(JSON.parse(await add('--as-of', String(before)))).toMatchObject({
      opening_balance: '0',
      opening_ledger: before,
    });
  });

  it('does not take a business that was created again for the one that it was', async () => {
    const { b, victim, add, happened } = await unlisted();
    const closedAt = new Date(Date.now() - 3_600_000);
    happened({ amount: 500n, toMuxedId: victim.muxedId, closedAt });
    const before = b.ledger;
    // It had other nonces when it paid this. Asked for again, it would be paid again.
    const paid = happened({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 30n,
      spentNonces: [5n],
      closedAt,
    });
    const refused = await add('--as-of', String(before));
    expect(refused).toContain('before this business was created');
    expect(refused).toContain(`last in ledger ${paid.ledger}, in ${paid.txHash}`);
    expect(refused).toContain('--nonce-key');
    // Unless somebody says that nobody will.
    const added = await add('--as-of', String(before), '--despite-payouts', 'yes');
    expect(JSON.parse(added)).toMatchObject({ opening_balance: '500', opening_ledger: before });
  });

  it('knows a business again that was created with the nonce key that it had', async () => {
    const { s, b, victim, add, happened } = await unlisted();
    const account = contractId();
    const create = async (...argv: string[]) => {
      const printed: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(line));
      try {
        await tenants.tenantCreate(['--name', 'Acme', '--account', account, ...argv]);
      } finally {
        log.mockRestore();
      }
      return JSON.parse(printed.join('\n')) as { tenant_id: string; nonce_key: string };
    };
    for (const wrong of ['', 'x', 'ab'.repeat(31), 'zz'.repeat(32)]) {
      await expect(create('--nonce-key', wrong)).rejects.toThrow('64 hex digits');
    }
    const given = 'ab'.repeat(32);
    const created = await create('--nonce-key', given);
    expect(created.nonce_key).toBe(given);
    expect(await nonceKeyOf(db, created.tenant_id)).toEqual({
      key: Buffer.from(given, 'hex'),
      given: true,
    });
    // It can have the ID that it had as well.
    const again = contractId();
    const id = '01A22BB4-82D5-79EE-885F-66555E07EA7C';
    const named = (...argv: string[]) => create(...argv, '--nonce-key', given);
    await expect(named('--id', 'x')).rejects.toThrow('not the ID of a business');
    await expect(named('--id', b.tenant.id)).rejects.toThrow('there is a business with this ID');
    expect((await named('--id', id, '--account', again)).tenant_id).toBe(id.toLowerCase());
    // Others have one of their own, and it is shown when there may be no backup with it.
    const { rows } = await db.query<{ nonce_key: Buffer }>(
      'SELECT nonce_key FROM tenants WHERE id = $1',
      [b.tenant.id],
    );
    expect(await nonceKeyOf(db, b.tenant.id)).toEqual({ key: rows[0]!.nonce_key, given: false });
    expect(rows[0]!.nonce_key).toHaveLength(32);
    // What was paid before it was created here is recognised.
    await db.query(
      `INSERT INTO audit_log (tenant_id, actor, action, detail)
       VALUES ($1, 'cli:ops', 'tenant.created', '{"nonce_key":"given"}')`,
      [b.tenant.id],
    );
    const closedAt = new Date(Date.now() - 3_600_000);
    happened({ amount: 500n, toMuxedId: victim.muxedId, closedAt });
    const before = b.ledger;
    happened({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 30n,
      spentNonces: [5n],
      closedAt,
    });
    expect(JSON.parse(await add('--as-of', String(before)))).toMatchObject({
      opening_ledger: before,
    });
    void s;
  });

  it('takes somebody’s word that a pool was used for something else', async () => {
    const { b, add, happened } = await unlisted();
    happened({ amount: 500n });
    happened({ from: b.tenant.account, to: accountAddress(), amount: 30n, spentNonces: [5n] });
    expect(await add()).toContain('--despite-payouts yes');
    expect(JSON.parse(await add('--despite-payouts', 'yes'))).toMatchObject({
      opening_balance: '470',
      opening_ledger: b.ledger,
    });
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

describe('withdrawal fail', () => {
  it('needs somebody who reads the chain, and has everybody notice if nobody did', async () => {
    const { s, run } = await operated();
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const fail = () => run(ops.withdrawalFail, w.id, '--reason', 'x');
    await notRead(s, '3 minutes');
    expect(await fail()).toContain('nobody is reading the chain');
    await s.ingest.pollOnce();
    // The first time, nobody has noticed yet.
    expect(await fail()).toContain(`until ledger ${b.ledger + 60}`);
    const until = b.ledger + 60 + MAX_APART;
    expect(await fail()).toContain(`can be valid until ledger ${until}; try again then`);
    while (b.ledger < until) await follows(s, Math.min(20, until - b.ledger));
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await fail()).toBe('cancelled');
  });

  it('takes what it is told, whatever that is cut in the middle of', async () => {
    const { s, run } = await operated();
    const { b, victim } = s;
    const w = await b.withdraw(victim, 10n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const reason = `${'x'.repeat(499)}\u{1F600} and so on`;
    expect(await run(ops.withdrawalFail, w.id, '--reason', reason)).toBe('cancelled');
    expect((await b.reload(w)).error).toBe(`${'x'.repeat(499)}\ufffd`);
    // Whatever an RPC has said about it, too.
    for (const said of ['\ud83d', 'x\0y']) {
      const other = await b.withdraw(victim, 10n);
      expect(await b.fail(other, 'x', said)).toBe('failed');
    }
  });
});

describe('withdrawal fail-all', () => {
  it('cancels what was asked for since somebody else had the API', async () => {
    const { s, run } = await operated();
    const { b, victim } = s;
    const all = (...more: string[]) =>
      run(ops.withdrawalFailAll, '--since', since.toISOString(), '--reason', 'INC', ...more);
    const before = [await b.withdraw(victim, 10n), await b.withdraw(victim, 11n)];
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { rows } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const since = rows[0]!.now;
    const planted: Withdrawal[] = [];
    for (let i = 0; i < 12; i++) planted.push(await b.withdraw(victim, 5n));
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // One of them is signed, and another one was made.
    expect(await look(as('withdrawals'), s, planted[3]!.id)).toBe(1);
    s.honest.spent.add(planted[4]!.nonce);
    const asked = await all();
    expect(asked).toContain('11 payouts that were asked for since then are waiting');
    expect((await b.reload(planted[0]!)).status).toBe('pending');
    const done = JSON.parse(await all('--yes', 'yes'));
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(done).toEqual({
      cancelled: 10,
      not_cancelled: [
        { id: planted[4]!.id, why: expect.stringContaining('says that this payout was made') },
      ],
    });
    for (const w of before) expect((await b.reload(w)).status).toBe('pending');
    expect(await availableOf(s, victim)).toBe(1_000n - 21n - 10n);
    s.honest.spent.delete(planted[4]!.nonce);
    expect(JSON.parse(await all('--yes', 'yes'))).toEqual({ cancelled: 1 });
    expect(await run(ops.withdrawalFailAll, '--since', 'x', '--reason', 'x')).toContain('a time');
  });
});

describe('withdrawal fail', () => {
  it('waits for forgotten signatures, whatever it is told about them', async () => {
    const { s, run } = await operated();
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // The database took over from another one a moment ago.
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger],
    );
    const fail = () => run(ops.withdrawalFail, w.id, '--reason', 'x');
    expect(await fail()).toContain('it may have forgotten a signature');
    for (const ttl of ['60 ledgers', 'x', '-1', '0', '1e9']) {
      vi.stubEnv('WITHDRAWAL_AUTH_TTL_LEDGERS', ttl);
      expect(await fail(), ttl).toContain('WITHDRAWAL_AUTH_TTL_LEDGERS must be an integer');
    }
    expect((await b.reload(w)).status).toBe('pending');
    await expect(
      db.tx((tx) =>
        failWithdrawal(
          tx,
          w.id,
          { code: 'x', message: 'x' },
          { unspentAt: b.ledger, signatureLedgers: Number.NaN },
        ),
      ),
    ).rejects.toThrow('cannot be valid for NaN ledgers');
  });
});

describe('reconcile, and doctor,', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('do not say that all is well when nobody could look', async () => {
    const { s, run } = await operated();
    process.exitCode = undefined;
    expect(JSON.parse(await run(ops.reconcile))).toMatchObject([{ status: 'ok' }]);
    expect(process.exitCode).toBeUndefined();
    s.honest.balance = () => {
      throw new Error('overloaded');
    };
    expect(JSON.parse(await run(ops.reconcile))).toMatchObject([
      { asset: 'USDC', status: 'error', reason: expect.any(String) },
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('do not say that books match which nobody has compared', async () => {
    const { s, run } = await operated();
    const b = await Books.create(db);
    const said = async () => {
      const lines = (await run(() => ops.doctor([]))).split('\n');
      return lines.slice(lines.findIndex((line) => line.includes(b.tenant.account)));
    };
    const books = async () => (await said()).find((line) => line.includes('books of USDC'));
    // It is new,
    expect(await books()).toContain('note  books of USDC: not compared with the chain yet');
    // or nobody looks after it.
    b.ledger += 1_000;
    s.b.ledger = b.ledger;
    for (const rpc of [s.honest, s.liar]) rpc.ledger = b.ledger;
    await b.ingest([]);
    expect(await books()).toContain('FAIL  books of USDC: have never been compared');
    await b.reconcile();
    expect(await books()).toContain('ok    books of USDC: match the chain');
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
