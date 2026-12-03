/** Things that happen. Every service has the rights that it has, and nothing may be refused. */
import {
  accountId,
  adjust,
  assetTotals,
  assignSuspense,
  type Customer,
  checkInvariants,
  createAsset,
  createCustomer,
  createTenant,
  customerBalances,
  type Database,
  getTenant,
  getWithdrawal,
  listLosses,
  listSuspense,
  type PoolEvent,
  pooled,
  reinstateEvent,
  requestWithdrawal,
  resumeWithdrawals,
  rewindCursor,
  setAssetEnabled,
  setCustomerStatus,
  transfer,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { encodeMuxedContract, formatEventId, parseAddress } from '@muxledger/stellar';
import { Account, MuxedAccount } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { FakeRpc, ingestor, payouts, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, another, Books, contractId } from '../helpers/fixtures.js';
import { waited } from '../helpers/two-rpcs.js';

let db: Database;
let owner: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, owner, as, drop } = await createDatabase(inject('databaseUrl')));
});
afterEach(async () => {
  expect(await checkInvariants(db)).toEqual([]);
});
afterAll(() => drop());

async function scene() {
  await db.query(`UPDATE withdrawals SET next_attempt_at = now() + interval '1 day'`);
  const b = await Books.create(db);
  const c = await b.customer();
  const rpc = FakeRpc.of(b);
  const ingest = ingestor(as('ingestor'), b.tenant, rpc);
  const reconcile = reconciler(as('reconciler'), rpc);
  const s = { b, c, rpc, ingest, reconcile };
  await happen(s, b.event({ amount: 10_000n, toMuxedId: c.muxedId }));
  return s;
}
type Scene = Awaited<ReturnType<typeof scene>>;

/** It happens, it is read, and the books are found to be right. */
async function happen(s: Scene, ...events: PoolEvent[]): Promise<void> {
  const { b, rpc, ingest } = s;
  for (const e of events) {
    rpc.events.push(e);
    const before = rpc.balance;
    const change =
      (e.to === b.tenant.account ? e.amount : 0n) - (e.from === b.tenant.account ? e.amount : 0n);
    rpc.balance = () => before() + change;
  }
  rpc.ledger = b.ledger;
  await waited({ db, b }, '1 hour');
  await ingest.pollOnce();
  expect((await s.reconcile.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'ok' });
}

/** All of it is read again. */
async function again(s: Scene): Promise<void> {
  await db.tx((tx) => rewindCursor(tx, s.b.tenant.id, 1_000, s.rpc.ledger));
  await happen(s);
}

const balance = async ({ b }: Scene, c: Customer) =>
  (await customerBalances(db, b.tenant.id, c.id))[0]!.balance;

async function pay(s: Scene, destination: string, amount: bigint, fee = 0n): Promise<Withdrawal> {
  const { b, c, rpc } = s;
  const w = await as('api').tx((tx) =>
    requestWithdrawal(tx, b.tenant.id, {
      customerId: c.id,
      asset: b.asset.id,
      amount,
      fee,
      destination,
      idempotencyKey: `k${Math.random()}`,
    }),
  );
  await s.reconcile.reconcileTenant(b.tenant.id, new Set([b.asset.id]));
  await db.query('UPDATE withdrawals SET next_attempt_at = now() WHERE id = $1', [w.id]);
  const { worker, signed } = payouts(as('withdrawals'), rpc);
  await worker.processOnce();
  expect(signed).toHaveLength(1);
  return getWithdrawal(db, b.tenant.id, w.id);
}

/** What suspense is short of is charged to somebody, and payouts are started again. */
async function cover(s: Scene, amount: bigint): Promise<void> {
  const { b, c } = s;
  let covered = 0n;
  for (const { eventId, short } of await listLosses(db, b.tenant.id)) {
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: c.id,
        to: 'suspense',
        amount: short,
        reason: 'x',
        actor: 'cli:ops',
        for: eventId,
      }),
    );
    covered += short;
  }
  expect(covered).toBe(amount);
  await as('api').tx(async (tx) => {
    const { withdrawalsPausedAt: seen } = await getTenant(tx, b.tenant.id);
    expect(await resumeWithdrawals(tx, b.tenant.id, 'api_key:1', seen!)).toBe(true);
  });
}

it('deposits: from the issuer, to nobody, of the largest numbers, several in one transaction', async () => {
  const s = await scene();
  const { b, c } = s;
  await happen(s, b.event({ amount: 5n, type: 'mint', from: null, toMuxedId: c.muxedId }));
  await happen(s, b.event({ amount: 5n, toMuxedId: (1n << 64n) - 1n }));
  await happen(s, b.event({ amount: 5n, toMuxedId: 0n }));
  await happen(s, b.event({ amount: (1n << 63n) - 1n, toMuxedId: c.muxedId }));
  await happen(s, b.event({ amount: 1n << 126n, toMuxedId: c.muxedId }));
  const first = b.event({ amount: 1n, toMuxedId: c.muxedId });
  const second = another(first);
  await happen(s, first, second, { ...another(second), amount: 0n });
  const expected = 10_000n + 5n + (1n << 63n) - 1n + (1n << 126n) + 2n;
  expect(await balance(s, c)).toBe(expected);
  await again(s);
  expect(await balance(s, c)).toBe(expected);
});

it('payouts: to every kind of address, and to the issuer, with a fee and without', async () => {
  const s = await scene();
  const { b } = s;
  const account = accountAddress();
  const contract = contractId();
  const muxed = (base: string, id: string) => new MuxedAccount(new Account(base, '0'), id);
  let out = 0n;
  for (const [destination, fee] of [
    [account, 0n],
    [muxed(account, '18446744073709551615').accountId(), 1n],
    [contract, 0n],
    [encodeMuxedContract(contract, (1n << 64n) - 1n), 3n],
    [b.asset.issuer!, 2n],
    [muxed(b.asset.issuer!, '7').accountId(), 0n],
  ] as const) {
    const w = await pay(s, destination, 11n, fee);
    const burn = { type: 'burn', to: null, toMuxedId: null } as const;
    const toIssuer = parseAddress(destination).base === b.asset.issuer;
    await happen(s, b.payoutEvent(w, w.nonce, toIssuer ? burn : {}));
    expect((await b.reload(w)).status, destination).toBe('confirmed');
    out += 11n + fee;
  }
  expect(await balance(s, s.c)).toBe(10_000n - out);
  await again(s);
});

it('two payouts on the same terms in one transaction, with a deposit in it', async () => {
  const s = await scene();
  const { b, c } = s;
  const to = accountAddress();
  const [w1, w2] = [await pay(s, to, 5n), await pay(s, to, 5n)];
  const first = b.payoutEvent(w1, w1.nonce, { spentNonces: [w1.nonce, w2.nonce] });
  const second = another(first);
  const deposit = {
    ...another(second),
    from: accountAddress(),
    to: b.tenant.account,
    toMuxedId: c.muxedId,
    spentNonces: null,
  };
  await happen(s, first, second, deposit);
  for (const w of [w1, w2]) expect((await b.reload(w)).status).toBe('confirmed');
  await again(s);
});

it('the pool paying itself, a clawback, a burn, what an admin does, and what follows', async () => {
  const s = await scene();
  const { b, c } = s;
  const from = b.tenant.account;
  await happen(s, b.event({ from, amount: 7n, toMuxedId: c.muxedId, spentNonces: [1n] }));
  await cover(s, 7n);
  await happen(s, b.event({ type: 'clawback', from, to: null, amount: 7n, spentNonces: [] }));
  await happen(s, b.event({ type: 'burn', from, to: null, amount: 1n, spentNonces: [] }));
  await happen(s, b.event({ from, to: accountAddress(), amount: 1n, spentNonces: [99n] }));
  await cover(s, 9n);
  await again(s);
  const w = await pay(s, accountAddress(), 3n);
  await happen(s, b.payoutEvent(w, w.nonce));
  await again(s);
  expect((await b.reload(w)).status).toBe('confirmed');
});

it('assets and customers that are disabled, and what is assigned later', async () => {
  const s = await scene();
  const { b, c } = s;
  const { id } = b.tenant;
  const status = (to: 'active' | 'disabled') =>
    as('api').tx((tx) => setCustomerStatus(tx, id, c.id, to, 'api_key:1'));
  await status('disabled');
  await happen(s, b.event({ amount: 5n, toMuxedId: c.muxedId }));
  await status('active');
  await db.tx((tx) => setAssetEnabled(tx, id, b.asset.id, false, 'cli'));
  await happen(s, b.event({ amount: 6n, toMuxedId: c.muxedId }));
  await db.tx((tx) => setAssetEnabled(tx, id, b.asset.id, true, 'cli'));
  for (const item of await listSuspense(as('api'), id, { limit: 10, status: 'open' })) {
    const assign = { id: item.id, customerId: c.id, actor: 'api_key:1' };
    await as('api').tx((tx) => assignSuspense(tx, id, assign));
  }
  await again(s);
  const other = await as('api').tx((tx) => createCustomer(tx, id, 'other'));
  const move = (from: string, to: string) =>
    as('api').tx((tx) => transfer(tx, id, { from, to, asset: b.asset.id, amount: 10n }));
  await move(c.id, other.id);
  await move(other.id, c.id);
  expect(await balance(s, c)).toBe(10_011n);
});

it('fees that are kept, given away, and kept again', async () => {
  const s = await scene();
  const { b, c } = s;
  for (const given of [5n, 3n]) {
    const w = await pay(s, accountAddress(), 10n, 5n);
    await happen(s, b.payoutEvent(w, w.nonce));
    await as('api').tx((tx) =>
      transfer(tx, b.tenant.id, { from: 'fees', to: c.id, asset: b.asset.id, amount: given }),
    );
  }
  expect(await balance(s, c)).toBe(10_000n - 30n + 8n);
});

it('fees that are below zero, from when that was possible, and come up again', async () => {
  const s = await scene();
  const { b, c } = s;
  const scope = { tenantId: b.tenant.id, assetId: b.asset.id };
  const fees = await db.tx((tx) => accountId(tx, { ...scope, kind: 'fees' }));
  const { accountId: account } = await pay(s, accountAddress(), 1n);
  const gift = (amount: bigint) =>
    owner.tx(async (tx) => {
      const { rows } = await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id');
      const id = rows[0]!.id;
      for (const [to, signed] of [
        [fees, -amount],
        [account, amount],
      ] as const) {
        await tx.query(
          `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id)
           VALUES ($1, $2, $3, $4, 0, 'adjust', 'adjustment', $2::uuid::text)`,
          [b.tenant.id, id, to, signed.toString()],
        );
      }
      await tx.query(
        `INSERT INTO audit_log (tenant_id, actor, action, target) VALUES ($1, 'x', 'ledger.adjusted', $2)`,
        [b.tenant.id, id],
      );
    });
  await expect(gift(20n)).rejects.toThrow('there are not that many fees');
  await owner.query('ALTER TABLE ledger_accounts DISABLE TRIGGER ledger_account_guard');
  await gift(20n);
  await owner.query('ALTER TABLE ledger_accounts ENABLE TRIGGER ledger_account_guard');
  const w = await pay(s, accountAddress(), 10n, 5n);
  await happen(s, b.payoutEvent(w, w.nonce));
  expect((await assetTotals(db, b.tenant.id, b.asset.id)).fees).toBe(-15n);
  await expect(gift(1n)).rejects.toThrow('there are not that many fees');
  expect(await balance(s, c)).toBe(10_000n + 20n - 15n);
});

it('a payout from one business to a customer of another', async () => {
  const s = await scene();
  const { b } = s;
  const two = await db.tx(async (tx) => {
    const tenant = await createTenant(tx, {
      name: 'Beta',
      account: contractId(),
      startLedger: 1_000,
    });
    const asset = await createAsset(tx, {
      tenantId: tenant.id,
      contract: b.asset.contract,
      code: 'USDC',
      issuer: b.asset.issuer,
      decimals: 7,
      openingBalance: 0n,
      openingLedger: 1_000,
    });
    return new Books(db, pooled(tenant), asset);
  });
  const theirs = await two.customer();
  const w = await pay(s, theirs.address, 70n, 1n);
  await happen(s, b.payoutEvent(w, w.nonce));
  const rpc = FakeRpc.of(two);
  rpc.events = s.rpc.events.filter((e) => e.to === two.tenant.account);
  rpc.ledger = b.ledger;
  rpc.balance = () => 70n;
  await waited({ db, b: two }, '1 hour');
  await ingestor(as('ingestor'), two.tenant, rpc).pollOnce();
  const [verdict] = await reconciler(as('reconciler'), rpc).reconcileTenant(two.tenant.id);
  expect(verdict).toMatchObject({ status: 'ok' });
  expect((await customerBalances(db, two.tenant.id, theirs.id))[0]!.balance).toBe(70n);
});

it('an asset that is listed while another is followed, with events of both before and after', async () => {
  const s = await scene();
  const { b, c } = s;
  const token = contractId();
  const deposit = (overrides: Partial<PoolEvent> = {}) =>
    b.event({ amount: 3n, toMuxedId: c.muxedId, ...overrides });
  const early = deposit({ token });
  await happen(s, deposit());
  const opening = b.ledger;
  await happen(s, deposit());
  await happen(s, deposit());
  const asset = await db.tx((tx) =>
    createAsset(tx, {
      tenantId: b.tenant.id,
      contract: token,
      code: 'EURC',
      issuer: accountAddress(),
      decimals: 7,
      openingBalance: 3n,
      openingLedger: opening,
    }),
  );
  s.rpc.events.push(early, deposit({ token, amount: 4n }));
  s.rpc.ledger = b.ledger;
  await s.ingest.pollOnce();
  const second = new FakeRpc(b.tenant.account, token);
  second.events = s.rpc.events.filter((e) => e.token === token);
  second.ledger = b.ledger;
  second.balance = () => 7n;
  for (const [rpc, of] of [
    [second, asset],
    [s.rpc, b.asset],
  ] as const) {
    const result = await reconciler(as('reconciler'), rpc).reconcileAsset(of);
    expect(result).toMatchObject({ status: 'ok' });
  }
});

it('an event that was undone and reinstated, twice, whatever was done with it', async () => {
  const s = await scene();
  const { b, c } = s;
  const friend = await b.customer();
  const e = b.event({ amount: 9n, toMuxedId: c.muxedId });
  await happen(s, e);
  const which = { eventId: e.id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
  for (const spent of [9_000n, 900n]) {
    await as('api').tx((tx) =>
      transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: spent }),
    );
    await db.tx((tx) => voidEvent(tx, b.tenant.id, which));
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    await again(s);
  }
  expect([await balance(s, c), await balance(s, friend)]).toEqual([109n, 9_900n]);
});

it('one transaction that pays out of two pools', async () => {
  const [one, two] = [await scene(), await scene()];
  const spending = [];
  for (const { b, c } of [one, two]) {
    spending.push(await b.withdraw(c, 100n), await b.withdraw(c, 7n));
  }
  const ledger = Math.max(one.b.ledger, two.b.ledger) + 1;
  const [w1, x1, w2, x2] = spending as [Withdrawal, Withdrawal, Withdrawal, Withdrawal];
  const pay = (s: Scene, w: Withdrawal, nonces: Withdrawal[]) => ({
    ...s.b.payoutEvent(w, w.nonce, { spentNonces: nonces.map((n) => n.nonce) }),
    ledger,
  });
  const first = pay(one, w1, [w1, x1]);
  const at = (event: number, e: PoolEvent): PoolEvent => ({
    ...e,
    txHash: first.txHash,
    eventIndex: event,
    id: formatEventId({ ledger, tx: 1, op: 0, event }),
  });
  const events = [
    at(0, first),
    at(1, pay(two, w2, [w2, x2])),
    at(2, pay(one, x1, [w1, x1])),
    at(3, pay(two, x2, [w2, x2])),
  ];
  // One RPC that knows both, as everywhere.
  const rpc = FakeRpc.of(one.b);
  rpc.filters = true;
  rpc.events = [...one.rpc.events, ...two.rpc.events, ...events];
  rpc.ledger = ledger;
  for (const { b } of [one, two]) {
    b.ledger = ledger;
    rpc.balances.set(b.tenant.account, () => 9_893n);
    await waited({ db, b }, '1 hour');
    await ingestor(as('ingestor'), b.tenant, rpc).pollOnce();
  }
  for (const [s, w] of [
    [one, w1],
    [one, x1],
    [two, w2],
    [two, x2],
  ] as const) {
    expect((await s.b.reload(w)).status).toBe('confirmed');
  }
  const reconcile = reconciler(as('reconciler'), rpc);
  for (const { b } of [one, two]) {
    expect((await reconcile.reconcileTenant(b.tenant.id))[0]).toMatchObject({ status: 'ok' });
  }
});
