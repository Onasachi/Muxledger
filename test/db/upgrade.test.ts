import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  adjust,
  audit,
  beginAttempt,
  bookEvent,
  checkInvariants,
  createCustomer,
  customerBalances,
  Database,
  getTenant,
  getWithdrawal,
  idempotent,
  listAssets,
  listLosses,
  migrate,
  owedBy,
  ROLES,
  recordReconciliation,
  reinstateEvent,
  rewindCursor,
  sendingStopped,
  shortfalls,
  transfer,
} from '@muxledger/core';
import { encodeMuxedContract, formatEventId } from '@muxledger/stellar';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { expect, inject, it } from 'vitest';
import { asRole, MIGRATIONS } from '../helpers/db.js';
import { Books, contractId } from '../helpers/fixtures.js';

const name = `upgrade_${randomUUID().slice(0, 8)}`;

/** The first `n` migrations, as they were when they were all there was. */
async function only(n: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'migrations-'));
  for (const file of (await readdir(MIGRATIONS)).sort().slice(0, n)) {
    await cp(path.join(MIGRATIONS, file), path.join(dir, file));
  }
  return dir;
}

/** A database as it was, and books in it. (What is reported has had a subject only since 0021.) */
async function before(
  n: number,
  work: (db: Database, b: Books, url: string, upgrade: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const name = `upgrade_${randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(inject('databaseUrl'));
  url.pathname = `/${name}`;
  const db = new Database(url.href);
  try {
    await migrate(db, await only(n));
    await db.query(`ALTER TABLE outbox ADD COLUMN subject TEXT,
                                       ALTER COLUMN event_id SET DEFAULT gen_random_uuid()`);
    await work(db, await Books.create(db), url.href, async () => {
      await db.query('ALTER TABLE outbox DROP COLUMN subject, ALTER COLUMN event_id DROP DEFAULT');
      await migrate(db, MIGRATIONS);
    });
  } finally {
    await db.close();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
}

it('a database from before comes through all migrations with everything it had', async () => {
  const admin = new pg.Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(inject('databaseUrl'));
  url.pathname = `/${name}`;
  const db = new Database(url.href);
  await migrate(db, await only(2));

  // ---------------------------------------------------------------- as it was
  const tenant = randomUUID();
  const asset = randomUUID();
  const account = contractId();
  const token = contractId();
  const [x, y] = [randomUUID(), randomUUID()];
  const run = (sql: string, ...values: unknown[]) => db.query(sql, values);
  await run(
    `INSERT INTO tenants (id, name, account_c, next_muxed_id) VALUES ($1, 'Acme', $2, 3)`,
    tenant,
    account,
  );
  await run(
    `INSERT INTO ingest_cursor (tenant_id, stream, cursor, ledger_seq)
     VALUES ($1, 'main', 'c', 900), ($1, 'unlisted', 'c', 900)`,
    tenant,
  );
  await run(
    `INSERT INTO assets (id, tenant_id, contract_c, code, issuer, decimals, opening_ledger)
     VALUES ($1, $2, $3, 'USDC', $4, 7, 100)`,
    asset,
    tenant,
    token,
    Keypair.random().publicKey(),
  );
  for (const [id, n] of [
    [x, 1n],
    [y, 2n],
  ] as const) {
    await run(
      `INSERT INTO customers (id, tenant_id, external_ref, muxed_id, address_w)
       VALUES ($1, $2, $3, $4, $5)`,
      id,
      tenant,
      `user_${n}`,
      n.toString(),
      encodeMuxedContract(account, n),
    );
  }
  const accounts: Record<string, string> = {};
  for (const [key, kind, customer] of [
    ['world', 'world', null],
    ['suspense', 'suspense', null],
    ['fees', 'fees', null],
    ['x', 'customer', x],
    ['y', 'customer', y],
  ] as const) {
    accounts[key] = randomUUID();
    await run(
      `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind, customer_id)
       VALUES ($1, $2, $3, $4, $5)`,
      accounts[key],
      tenant,
      asset,
      kind,
      customer,
    );
  }
  const post = (
    from: string,
    to: string,
    amount: number,
    reason: string,
    ref: [string, string] = ['', ''],
    ledger: number | null = null,
    txn = randomUUID(),
  ) =>
    db.tx(async (tx) => {
      for (const [leg, signed] of [
        [from, -amount],
        [to, amount],
      ] as const) {
        await tx.query(
          `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id, ledger_seq)
           VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)`,
          [tenant, txn, accounts[leg], signed, reason, ref[0] || null, ref[1] || null, ledger],
        );
      }
    });
  let events = 0;
  const event = async (
    direction: 'in' | 'out',
    amount: number,
    status: string,
    more: { to?: string; muxed?: number; customer?: string; withdrawal?: string; tx?: string } = {},
  ) => {
    events += 1;
    const { rows } = await run(
      `INSERT INTO chain_events
         (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index,
          token_c, asset_id, from_addr, to_addr, amount, to_muxed_id, closed_at, status,
          customer_id, withdrawal_id)
       VALUES ($1, $2, $3, 'transfer', $4, $5, 0, 0, $6, $7, 'G', $8, $9, $10, now(), $11, $12, $13)
       RETURNING id`,
      tenant,
      `event-${events}`,
      direction,
      800 + events,
      more.tx ?? `tx${events}`,
      token,
      asset,
      more.to ?? account,
      amount,
      more.muxed ?? null,
      status,
      more.customer ?? null,
      more.withdrawal ?? null,
    );
    return { row: rows[0]!['id'] as string, ledger: 800 + events };
  };
  const credit = async (who: 'x' | 'y', amount: number) => {
    const [customer, muxed] = who === 'x' ? [x, 1] : [y, 2];
    const e = await event('in', amount, 'credited', { customer, muxed });
    await post('world', who, amount, 'deposit', ['chain_event', e.row], e.ledger);
  };
  await credit('x', 1_000);
  await credit('y', 500);
  const stray = await event('in', 7, 'suspense');
  await post('world', 'suspense', 7, 'deposit', ['chain_event', stray.row], stray.ledger);
  const transfer = randomUUID();
  await post('x', 'y', 30, 'transfer', ['transfer', transfer], null, transfer);
  await run(
    `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
     VALUES ($1, $2, $3, $4, $5, 30)`,
    transfer,
    tenant,
    asset,
    x,
    y,
  );

  const destination = Keypair.random().publicKey();
  const withdraw = async (key: string, amount: number, fee = 0) => {
    const id = randomUUID();
    await run(
      `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                                destination_base, amount, fee, idem_key, status)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, 'pending')`,
      id,
      tenant,
      x,
      asset,
      accounts['x'],
      destination,
      amount,
      fee,
      key,
    );
    return id;
  };
  const sign = (id: string, nonce: number, state: string) =>
    run(
      `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, expiration_ledger,
                                        func_xdr, auth_xdr, state)
       VALUES ($1, $2, $3, $4, 950, 'f', 'a', $5)`,
      randomUUID(),
      tenant,
      id,
      nonce,
      state,
    );
  const pending = await withdraw('w-pending', 10);
  const submitted = await withdraw('w-submitted', 20, 1);
  await sign(submitted, -4, 'dead');
  await sign(submitted, 5, 'live');
  await run(`UPDATE withdrawals SET status = 'submitted' WHERE id = $1`, submitted);
  const confirmed = await withdraw('w-confirmed', 40, 2);
  await sign(confirmed, 6, 'landed');
  const paid = await event('out', 40, 'settled', {
    to: destination,
    customer: x,
    withdrawal: confirmed,
    tx: 'paid',
  });
  await run(
    `UPDATE withdrawals SET status = 'confirmed', tx_hash = 'paid', settled_ledger = $2 WHERE id = $1`,
    confirmed,
    paid.ledger,
  );
  await post('x', 'world', 40, 'withdrawal', ['withdrawal', confirmed], paid.ledger);
  await post('x', 'fees', 2, 'fee', ['withdrawal', confirmed]);
  const failed = await withdraw('w-failed', 50);
  await run(`UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`, failed);
  const before = (await run('SELECT id, balance, held FROM ledger_accounts ORDER BY id')).rows;
  const request = {
    tenantId: tenant,
    key: 'signup-1',
    method: 'POST',
    path: '/v1/customers',
    body: { external_ref: 'user_1' },
  };

  // ---------------------------------------------------------------- as it is now
  const { applied } = await migrate(db, MIGRATIONS);
  expect(applied.length).toBeGreaterThanOrEqual(5);
  expect((await migrate(db, MIGRATIONS)).applied).toEqual([]);
  expect((await run('SELECT id, balance, held FROM ledger_accounts ORDER BY id')).rows).toEqual(
    before,
  );
  expect(await checkInvariants(db)).toEqual([]);

  // Payouts under way keep the nonce that their signature has, and can still land.
  const acme = await getTenant(db, tenant);
  const [usdc] = await listAssets(db, tenant);
  expect((await getWithdrawal(db, tenant, submitted)).nonce).toBe(5n);
  const landed = {
    id: formatEventId({ ledger: 940, tx: 1, op: 0, event: 0 }),
    ledger: 940,
    txHash: 'late',
    opIndex: 0,
    eventIndex: 0,
    closedAt: new Date(),
    token,
    type: 'transfer' as const,
    from: account,
    to: destination,
    amount: 20n,
    toMuxedId: null,
    hasUnusableMuxedId: false,
    asset: null,
    spentNonces: [5n],
  };
  expect(await db.tx((tx) => bookEvent(tx, acme, usdc!, landed))).toEqual(['settled']);

  // Those that had not been signed can be.
  const books = new Books(db, acme, usdc!);
  books.ledger = 950;
  await run(`UPDATE ingest_cursor SET ledger_seq = 950 WHERE tenant_id = $1`, tenant);
  await books.compared(950);
  await recordReconciliation(db, usdc!, { ledgerSeq: 950, onChain: 1_447n });
  const w = await getWithdrawal(db, tenant, pending);
  const attempt = await db.tx((tx) =>
    beginAttempt(tx, {
      withdrawal: w,
      tip: 950,
      signedLedger: 950,
      expirationLedger: 1_010,
      func: 'f',
      auth: 'a',
    }),
  );
  expect(attempt?.nonce).toBe(w.nonce);

  // New customers continue the sequence, and old keys still mean what they meant.
  const third = await db.tx((tx) => createCustomer(tx, tenant, 'user_3'));
  expect(third.muxedId / 1_000_000_000n).toBe(3n);
  let ran = 0;
  for (let i = 0; i < 2; i++) {
    await idempotent(db, { ...request, route: 'POST /v1/customers' }, async () => {
      ran += 1;
      return { status: 201, body: {} };
    });
  }
  expect(ran).toBe(1);
  expect(await checkInvariants(db)).toEqual([]);
  await db.close();
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
});

it('what was undone before stays what it was, and what was paid back is not collected again', async () => {
  await before(17, async (db, b, _, upgrade) => {
    const [c, other] = [await b.customer(), await b.customer()];
    const real = await b.deposit(c, 900n);
    await b.deposit(other, 100n);
    await db.query(
      `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind)
       VALUES (gen_random_uuid(), $1, $2, 'fees')`,
      [b.tenant.id, b.asset.id],
    );
    const { rows: accounts } = await db.query<{
      id: string;
      kind: string;
      customer_id: string | null;
    }>('SELECT id, kind, customer_id FROM ledger_accounts WHERE tenant_id = $1', [b.tenant.id]);
    const of = (kind: string) =>
      accounts.find((a) => a.kind === kind || a.customer_id === kind)!.id;
    const post = (reason: string, ref: [string, string], ledger: number | null, legs: object) =>
      db.tx(async (tx) => {
        const txn = randomUUID();
        for (const [account, amount] of Object.entries(legs)) {
          await tx.query(
            `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after,
                                         reason, ref_type, ref_id, ledger_seq, note)
             VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, 'INC')`,
            [b.tenant.id, txn, account, amount, reason, ...ref, ledger],
          );
        }
      });
    const requested = async (who: string, amount: number, fee: number, nonce: number) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                                  destination_base, amount, fee, idem_key, nonce, status)
         VALUES ($1, $2, $3, $4, $5, 'G', 'G', $6, $7, 'k' || $8::bigint, $8, 'pending')`,
        [id, b.tenant.id, who, b.asset.id, of(who), amount, fee, nonce],
      );
      await db.query(
        `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
                                          expiration_ledger, func_xdr, auth_xdr, state)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'f', 'a', 'live')`,
        [b.tenant.id, id, nonce, b.ledger, b.ledger + 60],
      );
      await db.query(`UPDATE withdrawals SET status = 'submitted' WHERE id = $1`, [id]);
      return id;
    };
    const undone = (eventId: string) =>
      audit(db, b.tenant.id, {
        actor: 'cli:ops',
        action: 'event.voided',
        target: eventId,
        detail: {},
      });

    // A deposit was undone after a payout of it was signed. When that had expired, it was given up
    // on, and what had never arrived was taken back.
    const { rows: rowsOf } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, real.id],
    );
    const w = await requested(c.id, 900, 0, 77);
    const never: [string, string] = ['chain_event', rowsOf[0]!.id];
    await post('void', never, real.ledger, { [of('world')]: 900, [of('suspense')]: -900 });
    await db.query('UPDATE withdrawals SET unfunded = 900 WHERE id = $1', [w]);
    await db.query(`UPDATE chain_events SET status = 'void' WHERE id = $1`, [rowsOf[0]!.id]);
    await undone(real.id);
    // Somebody else's payout was said to have been made, and had not been. It stayed confirmed, and
    // its amount came back to suspense, and from there to them.
    const p = await requested(other.id, 40, 2, 78);
    const lie = b.event({ from: b.tenant.account, to: 'G', amount: 40n });
    const { rows: said } = await db.query<{ id: string }>(
      `INSERT INTO chain_events
         (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash, op_index, event_index,
          token_c, asset_id, from_addr, to_addr, amount, closed_at, status, customer_id,
          withdrawal_id, spent_nonces)
       VALUES ($1, $2, 'out', 'transfer', $3, $4, 0, 0, $5, $6, $7, 'G', 40, now(), 'settled', $8,
               $9, '{78}')
       RETURNING id`,
      [
        b.tenant.id,
        lie.id,
        lie.ledger,
        lie.txHash,
        b.asset.contract,
        b.asset.id,
        b.tenant.account,
        other.id,
        p,
      ],
    );
    await db.query(
      `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3 WHERE id = $1`,
      [p, lie.txHash, lie.ledger],
    );
    await db.query(
      `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2 WHERE withdrawal_id = $1`,
      [p, lie.txHash],
    );
    const paid: [string, string] = ['withdrawal', p];
    await post('withdrawal', paid, lie.ledger, { [of(other.id)]: -40, [of('world')]: 40 });
    await post('fee', paid, null, { [of(other.id)]: -2, [of('fees')]: 2 });
    const unmade: [string, string] = ['chain_event', said[0]!.id];
    await post('void', unmade, lie.ledger, { [of('world')]: -40, [of('suspense')]: 40 });
    await db.query(`UPDATE chain_events SET status = 'void' WHERE id = $1`, [said[0]!.id]);
    await undone(lie.id);
    b.ledger += 100;
    await db.query(
      `UPDATE withdrawal_attempts SET state = 'dead', unspent_ledger = $2 WHERE withdrawal_id = $1`,
      [w, b.ledger],
    );
    await db.query(`UPDATE withdrawals SET status = 'pending' WHERE id = $1`, [w]);
    await db.query(`UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`, [w]);
    await post('void', ['withdrawal', w], null, { [of(c.id)]: -900, [of('suspense')]: 900 });

    await upgrade();
    expect(await checkInvariants(db)).toEqual([]);
    expect(await owedBy(db, of(c.id))).toBe(0n);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect((await getWithdrawal(db, b.tenant.id, p)).status).toBe('confirmed');
    // It was made after all, and nobody believes that it is the same.
    const made = b.event({ from: b.tenant.account, to: 'G', amount: 40n, spentNonces: [78n] });
    expect(await b.ingest([made])).toEqual(['unexpected']);
    // And the deposit was real.
    const which = { eventId: real.id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, real.ledger - 1, b.ledger));
    expect(await b.ingest([real])).toEqual(['credited']);
    expect((await customerBalances(db, b.tenant.id, c.id))[0]!.balance).toBe(900n);
    expect(await checkInvariants(db)).toEqual([]);
  });
});

/** Books as they were kept before 0021. */
function old(db: Database, b: Books) {
  const account = async (who: string) => {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM ledger_accounts
        WHERE tenant_id = $1 AND (kind = $2 OR customer_id::text = $2)`,
      [b.tenant.id, who],
    );
    return rows[0]!.id;
  };
  const post = (
    reason: string,
    ref: [string, string],
    ledger: number | null,
    legs: [string, number][],
    txn = randomUUID(),
  ) =>
    db.tx(async (tx) => {
      for (const [who, amount] of legs) {
        await tx.query(
          `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id, ledger_seq, note)
           VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, 'INC')`,
          [b.tenant.id, txn, await account(who), amount, reason, ...ref, ledger],
        );
      }
    });
  const rowOf = async (eventId: string) => {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2 ORDER BY id DESC',
      [b.tenant.id, eventId],
    );
    return rows[0]!.id;
  };
  const adjusted = async (from: string, to: string, amount: number) => {
    const txn = randomUUID();
    await post(
      'adjust',
      ['adjustment', txn],
      null,
      [
        [from, -amount],
        [to, amount],
      ],
      txn,
    );
    await audit(db, b.tenant.id, {
      actor: 'cli:ops',
      action: 'ledger.adjusted',
      target: txn,
      detail: { asset: 'USDC', from, to, amount: String(amount), reason: 'INC' },
    });
  };
  /** Both at once, as it has to be. */
  const voided = async (eventId: string, ledger: number, legs: [string, number][]) => {
    const row = await rowOf(eventId);
    const on = await Promise.all(legs.map(async ([who, n]) => [await account(who), n] as const));
    await db.tx(async (tx) => {
      const txn = randomUUID();
      for (const [id, amount] of on) {
        await tx.query(
          `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id, ledger_seq, note)
           VALUES ($1, $2, $3, $4, 0, 'void', 'chain_event', $5, $6, 'INC')`,
          [b.tenant.id, txn, id, amount, row, ledger],
        );
      }
      await tx.query(`UPDATE chain_events SET status = 'void' WHERE id = $1`, [row]);
    });
    await audit(db, b.tenant.id, {
      actor: 'cli:ops',
      action: 'event.voided',
      target: eventId,
      detail: {},
    });
  };
  const balance = async (c: { id: string }) =>
    (await customerBalances(db, b.tenant.id, c.id))[0]!.balance;
  return { account, post, rowOf, adjusted, voided, balance };
}

it('what a customer had paid back with an adjustment is not owed', async () => {
  await before(19, async (db, b, _, upgrade) => {
    const was = old(db, b);
    const c = await b.customer();
    const lie = await b.deposit(c, 900n);
    const w = await b.withdraw(c, 900n);
    await was.voided(lie.id, lie.ledger, [
      ['world', 900],
      ['suspense', -900],
    ]);
    await db.query('UPDATE withdrawals SET unfunded = 900 WHERE id = $1', [w.id]);
    await b.deposit(c, 1_000n);
    await was.adjusted(c.id, 'suspense', 900);

    await upgrade();
    expect(await checkInvariants(db)).toEqual([]);
    expect(await owedBy(db, w.accountId)).toBe(0n);
    expect(await sendingStopped(db, w.id)).toBeNull();
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    b.ledger += 20;
    await b.ingest([]);
    expect(await b.fail(w)).toBe('failed');
    // They brought 1,000, and nothing was paid.
    expect((await customerBalances(db, b.tenant.id, c.id))[0]!.available).toBe(1_000n);
  });
});

it('what was credited again before there were repayments, and then charged, is settled', async () => {
  await before(17, async (db, b, _, upgrade) => {
    const was = old(db, b);
    const [c, friend] = [await b.customer(), await b.customer()];
    const real = await b.deposit(c, 100n);
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 100n }),
    );
    await was.voided(real.id, real.ledger, [
      ['world', 100],
      ['suspense', -100],
    ]);
    await db.query('UPDATE chain_events SET void_lifted = true WHERE event_id = $1', [real.id]);
    await db.query('UPDATE event_audits SET ledger_seq = $1 WHERE asset_id = $2', [
      real.ledger - 1,
      b.asset.id,
    ]);
    // It is booked again, in full, as it was then. And they are charged for what they had spent.
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
         op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, to_muxed_id,
         closed_at, status, customer_id)
       VALUES ($1, $2, 'in', 'transfer', $3, $4, 0, 0, $5, $6, $7, $8, 100, $9, now(), 'credited', $10)
       RETURNING id`,
      [
        ...[b.tenant.id, real.id, real.ledger, real.txHash, b.asset.contract, b.asset.id],
        ...[real.from, real.to, c.muxedId.toString(), c.id],
      ],
    );
    await was.post('deposit', ['chain_event', rows[0]!.id], real.ledger, [
      ['world', -100],
      [c.id, 100],
    ]);
    await was.adjusted(c.id, 'suspense', 100);
    const balances = async () => [await was.balance(c), await was.balance(friend)];
    expect(await balances()).toEqual([0n, 100n]);

    await upgrade();
    expect(await checkInvariants(db)).toEqual([]);
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect(await balances()).toEqual([0n, 100n]);
  });
});

it('what somebody had paid was for what they owed, whatever else was missing longer', async () => {
  await before(19, async (db, b, _, upgrade) => {
    const was = old(db, b);
    const [c, friend] = [await b.customer(), await b.customer()];
    const theft = b.event({ from: b.tenant.account, to: 'G', amount: 400n, spentNonces: [] });
    await b.deposit(friend, 1_000n);
    await b.ingest([theft]);
    const lie = await b.deposit(c, 300n);
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 300n }),
    );
    await was.voided(lie.id, lie.ledger, [
      ['world', 300],
      ['suspense', -300],
    ]);
    await b.deposit(c, 500n);
    await was.adjusted(c.id, 'suspense', 350);

    await upgrade();
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.eventId, l.short])).toEqual([
      [theft.id, 350n],
    ]);
    expect(await owedBy(db, await was.account(c.id))).toBe(0n);
    expect(await checkInvariants(db)).toEqual([]);
  });
});

it('what others had been charged for is settled, and nothing else is', async () => {
  await before(19, async (db, b, _, upgrade) => {
    const was = old(db, b);
    const [c, friend] = [await b.customer(), await b.customer()];
    await b.deposit(friend, 1_000n);
    const theft = (amount: bigint) =>
      b.event({ from: b.tenant.account, to: 'G', amount, spentNonces: [] });
    // What the pool held before is there as well. It was nobody's decision that it bears anything.
    await b.deposit(null, 5n);
    const lie = await b.deposit(c, 100n);
    const [first, second] = [theft(300n), theft(400n)];
    await b.ingest([first, second]);
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 100n }),
    );
    await was.voided(lie.id, lie.ledger, [
      ['world', 100],
      ['suspense', -100],
    ]);
    await was.adjusted(friend.id, 'suspense', 450);
    // Some of it was given back.
    await was.adjusted('suspense', friend.id, 20);

    await upgrade();
    expect(await checkInvariants(db)).toEqual([]);
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.eventId, l.short])).toEqual([
      // In the order in which they were booked: 100, 300, and then what was left of 430.
      [second.id, 370n],
    ]);
    expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 370n }]);
    await db.tx((tx) =>
      adjust(tx, b.tenant.id, {
        asset: 'USDC',
        from: friend.id,
        to: 'suspense',
        amount: 370n,
        reason: 'x',
        actor: 'x',
      }),
    );
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    expect(await checkInvariants(db)).toEqual([]);
  });
});

it('an old payout that was undone is not debited again by whoever takes over the ingestor', async () => {
  await before(17, async (db, b, url, upgrade) => {
    const was = old(db, b);
    const c = await b.customer();
    await b.deposit(c, 1_000n);
    const id = randomUUID();
    await db.query(
      `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                                destination_base, amount, fee, idem_key, nonce, status)
       VALUES ($1, $2, $3, $4, $5, 'G', 'G', 40, 0, 'k', 78, 'pending')`,
      [id, b.tenant.id, c.id, b.asset.id, await was.account(c.id)],
    );
    await db.query(
      `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
                                        expiration_ledger, func_xdr, auth_xdr, state)
       VALUES (gen_random_uuid(), $1, $2, 78, $3, $4, 'f', 'a', 'live')`,
      [b.tenant.id, id, b.ledger, b.ledger + 60],
    );
    await db.query(`UPDATE withdrawals SET status = 'submitted' WHERE id = $1`, [id]);
    const lie = b.event({ from: b.tenant.account, to: 'G', amount: 40n });
    await db.query(
      `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
         op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, closed_at, status,
         customer_id, withdrawal_id, spent_nonces)
       VALUES ($1, $2, 'out', 'transfer', $3, $4, 0, 0, $5, $6, $7, 'G', 40, now(), 'settled', $8, $9,
               '{78}')`,
      [
        ...[b.tenant.id, lie.id, lie.ledger, lie.txHash, b.asset.contract, b.asset.id],
        ...[b.tenant.account, c.id, id],
      ],
    );
    await db.query(
      `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3 WHERE id = $1`,
      [id, lie.txHash, lie.ledger],
    );
    await db.query(
      `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2 WHERE withdrawal_id = $1`,
      [id, lie.txHash],
    );
    await was.post('withdrawal', ['withdrawal', id], lie.ledger, [
      [c.id, -40],
      ['world', 40],
    ]);
    await was.voided(lie.id, lie.ledger, [
      ['world', -40],
      ['suspense', 40],
    ]);
    await was.adjusted('suspense', c.id, 40);

    await upgrade();
    expect(await checkInvariants(db)).toEqual([]);
    expect(await was.balance(c)).toBe(1_000n);
    const ingestor = new Database(asRole(url, ROLES.ingestor));
    const [own, world] = [await was.account(c.id), await was.account('world')];
    await expect(
      ingestor.tx(async (tx) => {
        for (const [on, amount] of [
          [own, -40],
          [world, 40],
        ] as const) {
          await tx.query(
            `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after,
                                         reason, ref_type, ref_id, ledger_seq)
             VALUES ($1, $2, $3, $4, 0, 'withdrawal', 'withdrawal', $5, $6)`,
            [b.tenant.id, id, on, amount, id, lie.ledger],
          );
        }
      }),
    ).rejects.toThrow('nothing happened that');
    await ingestor.close();
    expect(await was.balance(c)).toBe(1_000n);
  });
});

it('entries that were numbered out of order before there was an order are no violation', async () => {
  const name = `upgrade_order_${randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(inject('databaseUrl'));
  url.pathname = `/${name}`;
  const db = new Database(url.href);
  const first = await mkdtemp(path.join(tmpdir(), 'migrations-'));
  const [init] = (await readdir(MIGRATIONS)).sort();
  await cp(path.join(MIGRATIONS, init!), path.join(first, init!));
  await migrate(db, first);

  const [tenant, asset, x, y] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const account = contractId();
  await db.query(`INSERT INTO tenants (id, name, account_c) VALUES ($1, 'A', $2)`, [
    tenant,
    account,
  ]);
  await db.query(
    `INSERT INTO ingest_cursor (tenant_id, stream, cursor, ledger_seq) VALUES ($1, 'main', 'c', 1)`,
    [tenant],
  );
  await db.query(
    `INSERT INTO assets (id, tenant_id, contract_c, code, issuer, decimals, opening_ledger)
     VALUES ($1, $2, $3, 'USDC', 'G', 7, 1)`,
    [asset, tenant, contractId()],
  );
  const accounts = new Map<string, string>();
  for (const [key, kind, customer] of [
    ['fees', 'fees', null],
    ['x', 'customer', x],
    ['y', 'customer', y],
  ] as const) {
    if (customer) {
      const id = key === 'x' ? 1n : 2n;
      await db.query(
        `INSERT INTO customers (id, tenant_id, external_ref, muxed_id, address_w)
         VALUES ($1, $2, $3, $4, $5)`,
        [customer, tenant, key, id.toString(), encodeMuxedContract(account, id)],
      );
    }
    const id = randomUUID();
    accounts.set(key, id);
    await db.query(
      `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind, customer_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, tenant, asset, kind, customer],
    );
  }
  // Moving fees is a transfer as any other, and needs no chain.
  const move = async (
    tx: { query: Database['query'] },
    id: string,
    from: string,
    to: string,
    amount: number,
  ) => {
    const legs = [
      [accounts.get(from)!, -amount],
      [accounts.get(to)!, amount],
    ].sort((p, q) => (p[0]! < q[0]! ? -1 : 1));
    for (const [on, n] of legs) {
      await tx.query(
        `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                     ref_type, ref_id)
         VALUES ($1, $2, $3, $4, 0, 'transfer', 'transfer', $2::uuid::text)`,
        [tenant, id, on, n],
      );
    }
    await tx.query(
      `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        tenant,
        asset,
        from === 'fees' ? null : from === 'x' ? x : y,
        to === 'x' ? x : y,
        amount,
      ],
    );
  };
  await db.tx((tx) => move(tx, randomUUID(), 'fees', 'x', 1_000));
  // One transfer holds the locks, and another arrives before it has posted. It is numbered
  // first, and booked second.
  let arriving: Promise<unknown> = Promise.resolve();
  await db.tx(async (tx) => {
    await tx.query('SELECT 1 FROM ledger_accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE', [
      [accounts.get('x'), accounts.get('y')],
    ]);
    arriving = db.tx((other) => move(other, randomUUID(), 'fees', 'x', 50));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await move(tx, randomUUID(), 'x', 'y', 300);
  });
  await arriving;
  const { rows } = await db.query<{ balance_after: string }>(
    'SELECT balance_after FROM ledger_entries WHERE account_id = $1 ORDER BY id',
    [accounts.get('x')],
  );
  expect(rows.map((r) => r.balance_after)).toEqual(['1000', '750', '700']);

  await migrate(db, MIGRATIONS);
  expect(await checkInvariants(db)).toEqual([]);
  const { rows: ordered } = await db.query<{ first: string; last: string }>(
    'SELECT first_ordered_entry() AS first, max(id) AS last FROM ledger_entries',
  );
  expect(Number(ordered[0]!.first)).toBeLessThanOrEqual(Number(ordered[0]!.last) + 1);
  expect(Number(ordered[0]!.first)).toBeGreaterThan(1);
  await db.close();
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
});

it('a database does not take itself for another one, because it says differently who it is', async () => {
  const admin = new pg.Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  const same = `${name}_same`;
  await admin.query(`CREATE DATABASE ${same}`);
  const url = new URL(inject('databaseUrl'));
  url.pathname = `/${same}`;
  const db = new Database(url.href);
  const known = async () =>
    (await db.query<{ known: boolean }>('SELECT lineage_is_known() AS known')).rows[0]!.known;
  await migrate(db, await only(17));
  await db.query(`INSERT INTO deployment (network_passphrase) VALUES ('test')`);
  const { rows } = await db.query<{ lineage: string }>('SELECT lineage FROM deployment');
  expect(rows[0]!.lineage).toMatch(/^\d+\/[0-9A-F]{8}$/);
  expect(await known()).toBe(true);
  await migrate(db, await only(18));
  await migrate(db, MIGRATIONS);
  expect(await known()).toBe(true);
  // One that was another one before, still is.
  await db.query(`UPDATE deployment SET lineage = 'another/00000001'`);
  await db.query(`DELETE FROM schema_migrations WHERE name LIKE '0019%'`);
  for (const what of [
    'TRIGGER ingest_cursor_guard ON ingest_cursor',
    'FUNCTION ingest_cursor_guard()',
    'FUNCTION shortfalls(uuid)',
    'FUNCTION last_movement(uuid)',
    'INDEX chain_events_moved',
  ]) {
    await db.query(`DROP ${what}`);
  }
  await migrate(db, MIGRATIONS);
  expect(await known()).toBe(false);
  await db.close();
  await admin.query(`DROP DATABASE ${same} WITH (FORCE)`);
  await admin.end();
});
