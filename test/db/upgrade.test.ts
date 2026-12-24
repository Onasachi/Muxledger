import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  adjust,
  audit,
  beginAttempt,
  bookEvent,
  checkInvariants,
  createApiKey,
  createAsset,
  createCustomer,
  createTenant,
  customerBalances,
  Database,
  derivedUuid,
  getTenant,
  getWithdrawal,
  idempotent,
  leaseOutbox,
  listAssets,
  listLosses,
  markDelivered,
  migrate,
  owedBy,
  pooled,
  ROLES,
  recordReconciliation,
  redeliver,
  reinstateEvent,
  rewindCursor,
  SecretBox,
  sendingStopped,
  setWebhook,
  shortfalls,
  transfer,
  voidEvent,
} from '@muxledger/core';
import { encodeMuxedContract, formatEventId } from '@muxledger/stellar';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { describe, expect, inject, it } from 'vitest';
import { asRole, MIGRATIONS } from '../helpers/db.js';
import { Books, contractId, isReading } from '../helpers/fixtures.js';

const name = `upgrade_${randomUUID().slice(0, 8)}`;

/** The first `n` migrations, as they were when they were all there was. */
async function only(n: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'migrations-'));
  for (const file of (await readdir(MIGRATIONS)).sort().slice(0, n)) {
    await cp(path.join(MIGRATIONS, file), path.join(dir, file));
  }
  return dir;
}

/**
 * What code relies on that was not there before: a subject of what is reported (since 0021), nonces
 * and addresses that are for the database to say (since 0022), and who has noticed that nobody was
 * reading (since 0023).
 */
async function shims(db: Database, n: number): Promise<() => Promise<void>> {
  await db.query(`ALTER TABLE ingest_cursor ADD COLUMN unnoticed_by_signer BOOLEAN,
                                            ADD COLUMN unnoticed_by_comparer BOOLEAN`);
  const noticed = () =>
    db.query(`ALTER TABLE ingest_cursor DROP COLUMN unnoticed_by_signer,
                                        DROP COLUMN unnoticed_by_comparer`);
  if (n >= 22) return async () => void (await noticed());
  const sql = await readFile(path.join(MIGRATIONS, '0022_owed.sql'), 'utf8');
  const functions = ['payout_nonce', 'free_nonce', 'deposit_address'].map((name) => {
    const start = sql.indexOf(`CREATE FUNCTION ${name}(`);
    return sql.slice(start, sql.indexOf('END $$;', start) + 7);
  });
  if (n < 21) {
    await db.query(`ALTER TABLE outbox ADD COLUMN subject TEXT,
                                       ALTER COLUMN event_id SET DEFAULT gen_random_uuid()`);
  }
  await db.query(`${functions.join('\n')}
    CREATE FUNCTION shim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'customers' THEN
        NEW.address_w := deposit_address((SELECT account_c FROM tenants WHERE id = NEW.tenant_id),
                                         NEW.muxed_id);
      ELSIF NEW.nonce IS NULL THEN
        NEW.nonce := free_nonce(NEW.tenant_id, NEW.idem_key);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER a_shim BEFORE INSERT ON customers FOR EACH ROW EXECUTE FUNCTION shim();
    CREATE TRIGGER a_shim BEFORE INSERT ON withdrawals FOR EACH ROW EXECUTE FUNCTION shim();`);
  return async () => {
    await noticed();
    if (n < 21) {
      await db.query('ALTER TABLE outbox DROP COLUMN subject, ALTER COLUMN event_id DROP DEFAULT');
    }
    await db.query(`
      DROP FUNCTION shim() CASCADE;
      DROP FUNCTION payout_nonce(BYTEA, TEXT, TEXT, INT), free_nonce(UUID, TEXT),
                    deposit_address(TEXT, NUMERIC);`);
  };
}

/** A database as it was, and books in it. */
async function before(
  n: number,
  work: (
    db: Database,
    b: Books,
    url: string,
    upgrade: (to?: number) => Promise<void>,
  ) => Promise<void>,
  options: { openingBalance?: bigint } = {},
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
    const done = await shims(db, n);
    const b = await Books.create(db, options);
    await work(db, b, url.href, async (to) => {
      await done();
      await migrate(db, to === undefined ? MIGRATIONS : await only(to));
      // (Somebody reads the chain again, and everybody has noticed.)
      await isReading(db, b.tenant.id);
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
  const books = new Books(db, pooled(acme), usdc!);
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
    txn: string = randomUUID(),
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
  const adjusted = async (from: string, to: string, amount: number, txn: string = randomUUID()) => {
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
  const suspense = async () => {
    const { rows } = await db.query<{ balance: string }>(
      `SELECT balance FROM ledger_accounts WHERE tenant_id = $1 AND kind = 'suspense'`,
      [b.tenant.id],
    );
    return BigInt(rows[0]!.balance);
  };
  const keepsFees = () =>
    db.query(
      `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind)
       VALUES (gen_random_uuid(), $1, $2, 'fees')`,
      [b.tenant.id, b.asset.id],
    );
  /** A payout that somebody said had been made. It was undone, stayed over, and is in suspense. */
  const undonePayout = async (c: { id: string }, amount: number, nonce: number) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
                                destination_base, amount, fee, idem_key, nonce, status)
       VALUES ($1, $2, $3, $4, $5, 'G', 'G', $6, 0, 'k' || $7::bigint, $7, 'pending')`,
      [id, b.tenant.id, c.id, b.asset.id, await account(c.id), amount, nonce],
    );
    await db.query(
      `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
                                        expiration_ledger, func_xdr, auth_xdr, state)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'f', 'a', 'live')`,
      [b.tenant.id, id, nonce, b.ledger, b.ledger + 60],
    );
    await db.query(`UPDATE withdrawals SET status = 'submitted' WHERE id = $1`, [id]);
    const lie = b.event({ from: b.tenant.account, to: 'G', amount: BigInt(amount) });
    await db.tx(async (tx) => {
      await tx.query(
        `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
           op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, closed_at, status,
           customer_id, withdrawal_id, spent_nonces)
         VALUES ($1, $2, 'out', 'transfer', $3, $4, 0, 0, $5, $6, $7, 'G', $8, now(), 'settled', $9,
                 $10, ARRAY[$11::bigint])`,
        [
          ...[b.tenant.id, lie.id, lie.ledger, lie.txHash, b.asset.contract, b.asset.id],
          ...[b.tenant.account, amount, c.id, id, nonce],
        ],
      );
      await tx.query(
        `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3 WHERE id = $1`,
        [id, lie.txHash, lie.ledger],
      );
      await tx.query(
        `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2 WHERE withdrawal_id = $1`,
        [id, lie.txHash],
      );
      const txn = randomUUID();
      for (const [who, n] of [
        [c.id, -amount],
        ['world', amount],
      ] as const) {
        await tx.query(
          `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                       ref_type, ref_id, ledger_seq)
           VALUES ($1, $2, $3, $4, 0, 'withdrawal', 'withdrawal', $5, $6)`,
          [b.tenant.id, txn, await account(who), n, id, lie.ledger],
        );
      }
    });
    await voided(lie.id, lie.ledger, [
      ['world', -amount],
      ['suspense', amount],
    ]);
  };
  return { account, post, rowOf, adjusted, voided, balance, suspense, keepsFees, undonePayout };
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
    // What was said to be nobody's, and never came, was lost by nobody.
    const stray = await b.deposit(null, 60n);
    await was.voided(stray.id, stray.ledger, [
      ['world', 60],
      ['suspense', -60],
    ]);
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
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.eventId, l.short, l.owed])).toEqual([
      // In the order in which they were booked: 100, 300, and then what was left of 430. But whoever
      // had spent the first has not paid that back.
      [lie.id, 0n, 100n],
      [second.id, 370n, 0n],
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
        for: second.id,
      }),
    );
    expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    expect(await checkInvariants(db)).toEqual([]);
  });
});

describe('what had been borne before it was said of what', () => {
  /** Invented, asked for, undone: "not made any more". The business has fees, and another customer. */
  async function robbed(db: Database, b: Books) {
    const was = old(db, b);
    const [thief, victim] = [await b.customer(), await b.customer()];
    await b.deposit(victim, 2_000n);
    await was.keepsFees();
    await was.adjusted(victim.id, 'fees', 1_000);
    const lie = await b.deposit(thief, 900n);
    const w = await b.withdraw(thief, 900n);
    await was.voided(lie.id, lie.ledger, [
      ['world', 900],
      ['suspense', -900],
    ]);
    await db.query('UPDATE withdrawals SET unfunded = 900 WHERE id = $1', [w.id]);
    return { was, thief, victim, lie, w };
  }

  it.each([
    ['nobody, and something of theirs was moved by way of suspense', 0n],
    ['nobody, and the opening balance hid that', 5_000n],
  ])('by %s, was not paid back', async (_, openingBalance) => {
    await before(
      19,
      async (db, b, __, upgrade) => {
        const { was, thief, w } = await robbed(db, b);
        const other = await b.customer();
        await b.deposit(other, 1n);
        // A deposit was assigned to them by mistake, and goes to whose it is. Fees bear something
        // meanwhile.
        await b.deposit(thief, 900n);
        await was.adjusted(thief.id, 'suspense', 900);
        await was.adjusted('fees', 'suspense', 900);
        await was.adjusted('suspense', other.id, 900);
        if (openingBalance === 0n) await was.adjusted('suspense', 'fees', 900);
        await upgrade();
        expect(await checkInvariants(db)).toEqual([]);
        expect(await owedBy(db, w.accountId)).toBe(900n);
        expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
        expect((await shortfalls(db, b.tenant.id)).map((s) => s.short)).toEqual(
          openingBalance === 0n ? [900n] : [],
        );
      },
      { openingBalance },
    );
  });

  it.each([
    ['by fees', 0n],
    ['by nobody, and the opening balance hid that', 5_000n],
  ])('%s, does not release a payout', async (_, openingBalance) => {
    await before(
      20,
      async (db, b, __, upgrade) => {
        const { was, thief, victim, lie, w } = await robbed(db, b);
        if (openingBalance === 0n) {
          await was.adjusted('fees', 'suspense', 900);
        } else {
          // A deposit was assigned to the wrong customer, and is moved.
          const other = await b.customer();
          await b.deposit(other, 1n);
          await was.adjusted(victim.id, 'suspense', 900);
          await was.adjusted('suspense', other.id, 900);
        }
        expect(await owedBy(db, w.accountId)).toBe(900n);
        await upgrade();
        expect(await checkInvariants(db)).toEqual([]);
        expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
        expect(await owedBy(db, w.accountId)).toBe(900n);
        // Payouts of others go on, as they did.
        expect(await shortfalls(db, b.tenant.id)).toEqual([]);
        expect(await listLosses(db, b.tenant.id)).toMatchObject([
          { eventId: lie.id, short: 0n, owed: 900n, payouts: [w.id] },
        ]);
        const { rows } = await db.query<{ detail: object }>(
          `SELECT detail FROM audit_log WHERE action = 'losses.settled_before'`,
        );
        expect(rows).toEqual([{ detail: { amount: '900' } }]);
        // What it held comes back when it is cancelled.
        b.ledger += 20;
        await b.ingest([]);
        expect(await b.fail(w)).toBe('failed');
        expect((await customerBalances(db, b.tenant.id, thief.id))[0]!.available).toBe(0n);
        expect(await was.suspense()).toBe(openingBalance + (openingBalance === 0n ? 900n : 0n));
        expect(await checkInvariants(db)).toEqual([]);
      },
      { openingBalance },
    );
  });

  it('by somebody else, was not paid back by whoever spent it', async () => {
    await before(20, async (db, b, _, upgrade) => {
      const was = old(db, b);
      const [c, friend] = [await b.customer(), await b.customer()];
      const real = await b.deposit(c, 900n);
      await db.tx((tx) =>
        transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 900n }),
      );
      await was.voided(real.id, real.ledger, [
        ['world', 900],
        ['suspense', -900],
      ]);
      await was.adjusted(friend.id, 'suspense', 900);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      expect(await shortfalls(db, b.tenant.id)).toEqual([]);
      // It was real.
      const which = { eventId: real.id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
      await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
      await db.tx((tx) => rewindCursor(tx, b.tenant.id, real.ledger - 1, b.ledger));
      expect(await b.ingest([real])).toEqual(['credited']);
      expect([await was.balance(c), await was.suspense()]).toEqual([0n, 900n]);
      await db.tx((tx) =>
        adjust(tx, b.tenant.id, {
          asset: 'USDC',
          from: 'suspense',
          to: friend.id,
          amount: 900n,
          reason: 'x',
          actor: 'x',
        }),
      );
      expect(await was.balance(friend)).toBe(900n);
      expect(await checkInvariants(db)).toEqual([]);
    });
  });

  it.each(['customer', 'fees'])(
    'by a %s that had been given the opening balance, is settled',
    async (payer) => {
      await before(
        20,
        async (db, b, _, upgrade) => {
          const was = old(db, b);
          const c = await b.customer();
          await b.deposit(c, 10n);
          await was.keepsFees();
          const who = payer === 'fees' ? 'fees' : c.id;
          await was.adjusted('suspense', who, 5_000);
          const theft = b.event({ from: b.tenant.account, to: 'G', amount: 900n, spentNonces: [] });
          await b.ingest([theft]);
          await was.adjusted(who, 'suspense', 900);
          await upgrade();
          expect(await checkInvariants(db)).toEqual([]);
          expect(await listLosses(db, b.tenant.id)).toEqual([]);
          expect(await shortfalls(db, b.tenant.id)).toEqual([]);
        },
        { openingBalance: 5_000n },
      );
    },
  );

  it('by whoever had spent it, and had been given the opening balance, is settled', async () => {
    await before(
      17,
      async (db, b, _, upgrade) => {
        const was = old(db, b);
        const [c, friend] = [await b.customer(), await b.customer()];
        const real = await b.deposit(c, 100n);
        await was.adjusted('suspense', c.id, 5_000);
        await db.tx((tx) =>
          transfer(tx, b.tenant.id, {
            from: c.id,
            to: friend.id,
            asset: b.asset.id,
            amount: 5_100n,
          }),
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
        // Booked again, in full, as it was then. And they are charged for what they had spent.
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
             op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, to_muxed_id,
             closed_at, status, customer_id)
           VALUES ($1, $2, 'in', 'transfer', $3, $4, 0, 0, $5, $6, $7, $8, 100, $9, now(),
                   'credited', $10)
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
        await upgrade();
        expect(await checkInvariants(db)).toEqual([]);
        expect(await listLosses(db, b.tenant.id)).toEqual([]);
        expect(await owedBy(db, await was.account(c.id))).toBe(0n);
      },
      { openingBalance: 5_000n },
    );
  });

  it('is not paid back, if it was given back', async () => {
    await before(19, async (db, b, _, upgrade) => {
      const was = old(db, b);
      const [c, friend] = [await b.customer(), await b.customer()];
      const lie = await b.deposit(c, 300n);
      await db.tx((tx) =>
        transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 300n }),
      );
      await was.voided(lie.id, lie.ledger, [
        ['world', 300],
        ['suspense', -300],
      ]);
      await b.deposit(c, 500n);
      // They paid, it was found to be unfair, and they paid a part.
      await was.adjusted(c.id, 'suspense', 300);
      await was.adjusted('suspense', c.id, 300);
      await was.adjusted(c.id, 'suspense', 120);
      await was.adjusted(friend.id, 'suspense', 180);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      expect(await owedBy(db, await was.account(c.id))).toBe(180n);
      expect(await shortfalls(db, b.tenant.id)).toEqual([]);
      const { rows } = await db.query<{ paid_before: string; covered_before: string }>(
        `SELECT paid_before, covered_before FROM chain_events WHERE event_id = $1`,
        [lie.id],
      );
      expect(rows).toEqual([{ paid_before: '120', covered_before: '300' }]);
    });
  });

  it('is paid back for the first, and then for the next, as far as it goes', async () => {
    await before(19, async (db, b, _, upgrade) => {
      const was = old(db, b);
      const [c, friend] = [await b.customer(), await b.customer()];
      await b.deposit(c, 1_000n);
      // Before there was anything to pay back, it was for something else.
      await was.adjusted(c.id, 'suspense', 70);
      const lies = [await b.deposit(c, 300n), await b.deposit(c, 100n)];
      await db.tx((tx) =>
        transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 1_330n }),
      );
      for (const lie of lies) {
        await was.voided(lie.id, lie.ledger, [
          ['world', Number(lie.amount)],
          ['suspense', -Number(lie.amount)],
        ]);
      }
      await b.deposit(c, 350n);
      await was.adjusted(c.id, 'suspense', 350);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      const { rows } = await db.query<{ paid_before: string; covered_before: string }>(
        `SELECT paid_before, covered_before FROM chain_events WHERE status = 'void' ORDER BY id`,
      );
      // (What had been there before makes up for the rest of it, as it did then.)
      expect(rows).toEqual([
        { paid_before: '300', covered_before: '300' },
        { paid_before: '50', covered_before: '100' },
      ]);
      expect(await owedBy(db, await was.account(c.id))).toBe(50n);
    });
  });

  it('is nothing, if a payout that was undone was made in another transaction', async () => {
    await before(19, async (db, b, _, upgrade) => {
      const was = old(db, b);
      const c = await b.customer();
      await b.deposit(c, 1_000n);
      await was.undonePayout(c, 900, 78);
      const real = b.event({ from: b.tenant.account, to: 'G', amount: 900n, spentNonces: [78n] });
      expect(await b.ingest([real])).toEqual(['unexpected']);
      expect(await was.suspense()).toBe(0n);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      expect(await listLosses(db, b.tenant.id)).toEqual([]);
      expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    });
  });

  it('by whoever was given back what a payout had cost that never happened, is settled', async () => {
    await before(19, async (db, b, _, upgrade) => {
      const was = old(db, b);
      const c = await b.customer();
      await b.deposit(c, 1_000n);
      await was.undonePayout(c, 900, 78);
      await was.adjusted('suspense', c.id, 900);
      const theft = b.event({ from: b.tenant.account, to: 'G', amount: 500n, spentNonces: [] });
      expect(await b.ingest([theft])).toEqual(['unexpected']);
      await was.adjusted(c.id, 'suspense', 500);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      expect(await listLosses(db, b.tenant.id)).toEqual([]);
      expect(await shortfalls(db, b.tenant.id)).toEqual([]);
    });
  });

  it.each([0n, 5_000n])(
    'was guessed by 0021, and is found out again as of then (%s there before)',
    async (openingBalance) => {
      const work: Parameters<typeof before>[1] = async (db, b, _, upgrade) => {
        const was = old(db, b);
        const c = await b.customer();
        await b.deposit(c, 2_000n);
        await was.adjusted(c.id, 'suspense', 100);
        const theft = (amount: bigint) =>
          b.event({ from: b.tenant.account, to: 'G', amount, spentNonces: [] });
        const [first, second] = [theft(600n), theft(300n)];
        await b.ingest([first]);
        await was.adjusted(c.id, 'suspense', 500);
        // It came as far as 0021, and something happened there.
        await upgrade(21);
        expect(await b.ingest([second])).toEqual(['unexpected']);
        const waiting = await b.deposit(null, 70n);
        const row = await was.rowOf(second.id);
        await was.post('repayment', ['chain_event', row], null, [
          [c.id, -100],
          ['suspense', 100],
        ]);
        await audit(db, b.tenant.id, {
          actor: 'cli:ops',
          action: 'ledger.adjusted',
          target: randomUUID(),
          detail: { settled: [{ event_id: second.id, amount: '100' }] },
        });
        await migrate(db, MIGRATIONS);
        expect(await checkInvariants(db)).toEqual([]);
        expect((await listLosses(db, b.tenant.id)).map((l) => [l.eventId, l.short])).toEqual([
          [second.id, 200n],
        ]);
        expect(await shortfalls(db, b.tenant.id)).toMatchObject([{ short: 200n }]);
        expect(await was.suspense()).toBe(openingBalance - 200n + waiting.amount);
      };
      await before(20, work, { openingBalance });
    },
  );
});

it('webhooks go on after an upgrade, whatever was waiting to be sent', async () => {
  // As 0021 wrote them: of a customer who had so many payouts in the queue.
  await before(21, async (db, b, _, upgrade) => {
    const payload = JSON.stringify({
      event_id: 'x',
      unfunded_payouts: Array.from({ length: 2_600 }, () => randomUUID()),
    });
    await db.query(
      `INSERT INTO outbox (tenant_id, event_type, subject, payload)
       VALUES ($1, 'event.voided', 'in/x', $2), ($1, 'deposit.credited', 'y', '{}')`,
      [b.tenant.id, payload],
    );
    const box = new SecretBox('11'.repeat(32));
    await setWebhook(db, box, b.tenant.id, { url: 'https://x.example' });
    const event = b.event({ amount: 5n });
    const many = Array.from({ length: 5_000 }, (_, i) => BigInt(i));
    await b.ingest([
      { ...event, from: b.tenant.account, to: 'G', spentNonces: many, toMuxedId: null },
    ]);
    // By way of 0022, which had them stop.
    await upgrade(22);
    await expect(leaseOutbox(db, { limit: 10, leaseSeconds: 10 })).rejects.toThrow('outbox_short');
    await migrate(db, MIGRATIONS);
    await isReading(db, b.tenant.id);
    const leased = await leaseOutbox(db, { limit: 10, leaseSeconds: 10 });
    expect(leased.map((l) => l.event.type)).toEqual([
      'event.voided',
      'deposit.credited',
      'outflow.unexpected',
    ]);
    const [long] = leased;
    await markDelivered(db, long!.id, 200);
    expect(await redeliver(db, b.tenant.id, long!.event.id)).toBe(true);
    // What was booked can be undone.
    await db.tx((tx) =>
      voidEvent(tx, b.tenant.id, {
        eventId: event.id,
        direction: 'out',
        reason: 'x',
        actor: 'cli:ops',
      }),
    );
    expect(await checkInvariants(db)).toEqual([]);
    // What is new is as short as it has to be.
    await expect(
      db.query('INSERT INTO outbox (tenant_id, event_type, payload) VALUES ($1, $2, $3)', [
        ...[b.tenant.id, 'event.voided', payload],
      ]),
    ).rejects.toThrow('too long for outbox');
    await expect(db.query(`UPDATE outbox SET last_error = repeat('x', 5000)`)).rejects.toThrow(
      'too long for outbox',
    );
  });
});

it('payouts that were open when it turned out that something never came hold what is owed', async () => {
  await before(22, async (db, b, _, upgrade) => {
    const was = old(db, b);
    const [thief, friend] = [await b.customer(), await b.customer()];
    await b.deposit(friend, 1_000n);
    await b.deposit(thief, 200n);
    const [first, second] = [await b.withdraw(thief, 100n), await b.withdraw(thief, 100n)];
    const lie = await b.deposit(thief, 100n);
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, { from: thief.id, to: friend.id, asset: b.asset.id, amount: 100n }),
    );
    await was.voided(lie.id, lie.ledger, [
      ['world', 100],
      ['suspense', -100],
    ]);
    await db.query('UPDATE withdrawals SET unfunded = 100 WHERE id = $1', [second.id]);
    // This one was asked for since, and there is something to pay it with.
    await b.deposit(thief, 30n);
    const later = await b.withdraw(thief, 30n);
    // Somebody else owes nothing.
    const other = await b.withdraw(friend, 10n);
    await upgrade();
    const { rows } = await db.query<{ id: string; unfunded: string }>(
      'SELECT id, unfunded FROM withdrawals ORDER BY id',
    );
    expect(rows.map((r) => [r.id, r.unfunded])).toEqual([
      [first.id, '100'],
      [second.id, '100'],
      [later.id, '0'],
      [other.id, '0'],
    ]);
    expect((await listLosses(db, b.tenant.id)).map((l) => [l.owed, l.payouts])).toEqual([
      [100n, [second.id]],
    ]);
    b.ledger += 20;
    await b.ingest([]);
    expect(await b.fail(second)).toBe('failed');
    expect(await listLosses(db, b.tenant.id)).toEqual([]);
    expect(await sendingStopped(db, first.id)).toBeNull();
    expect(await checkInvariants(db)).toEqual([]);
  });
});

it('payouts that were asked for since something was spent are theirs, whatever else was undone', async () => {
  await before(22, async (db, b, _, upgrade) => {
    const was = old(db, b);
    const [c, friend] = [await b.customer(), await b.customer()];
    await b.deposit(friend, 1_000n);
    const lie = await b.deposit(c, 100n);
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, { from: c.id, to: friend.id, asset: b.asset.id, amount: 100n }),
    );
    await was.voided(lie.id, lie.ledger, [
      ['world', 100],
      ['suspense', -100],
    ]);
    // They owe 100. They bring 500, and ask for that. What is made up then is undone before any of
    // it was spent.
    await b.deposit(c, 500n);
    const w = await b.withdraw(c, 500n);
    const other = await b.deposit(c, 50n);
    await was.voided(other.id, other.ledger, [
      ['world', 50],
      [c.id, -50],
    ]);
    await upgrade();
    expect(await owedBy(db, w.accountId)).toBe(100n);
    expect(await sendingStopped(db, w.id)).toBeNull();
    expect((await listLosses(db, b.tenant.id)).map((l) => l.payouts)).toEqual([[]]);
  });
});

describe('what was charged for a payout that had been forgotten', () => {
  /**
   * 900 are made up, and asked for. It is undone, and the payout is not made any more. Then they
   * bring 1,000 of their own, and 900 of that they have been paid, by a database that was lost.
   */
  async function forgotten(db: Database, b: Books, paid = 900n) {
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
    const event = b.event({ from: b.tenant.account, to: 'G', amount: paid, spentNonces: [5n] });
    expect(await b.ingest([event])).toEqual(['unexpected']);
    return { was, c, lie, w, event };
  }

  it.each([
    ['the same amount', 900n, null],
    ['its event as the key', 850n, 'event'],
    ['its transaction as the key', 850n, 'transaction'],
  ] as const)('was not paid back for something else (%s)', async (_, paid, key) => {
    await before(19, async (db, b, __, upgrade) => {
      const { was, c, lie, w, event } = await forgotten(db, b, paid);
      const txn =
        key === null
          ? undefined
          : derivedUuid(b.tenant.id, 'adjust', key === 'event' ? event.id : event.txHash);
      await was.adjusted(c.id, 'suspense', 900, txn);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      await db.query(
        'UPDATE tenants SET withdrawals_paused_at = NULL, withdrawals_paused_reason = NULL',
      );
      // They brought 1,000, and have that. The payout is not theirs to have.
      expect(await sendingStopped(db, w.id)).toBe('its money never arrived');
      const losses = await listLosses(db, b.tenant.id);
      expect(losses.map((l) => [l.eventId, l.short, l.owed, l.payouts])).toEqual([
        [lie.id, paid, 900n, [w.id]],
      ]);
      b.ledger += 20;
      await b.ingest([]);
      expect(await b.fail(w)).toBe('failed');
      expect(await listLosses(db, b.tenant.id)).toEqual([]);
      expect((await customerBalances(db, b.tenant.id, c.id))[0]!.available).toBe(100n);
      expect(await checkInvariants(db)).toEqual([]);
    });
  });

  it('leaves them owing it, with whatever payouts were open then', async () => {
    await before(19, async (db, b, _, upgrade) => {
      const was = old(db, b);
      const c = await b.customer();
      // They bring 900, and 900 more are made up. They ask for 900 twice.
      await b.deposit(c, 900n);
      const lie = await b.deposit(c, 900n);
      const [first, second] = [await b.withdraw(c, 900n), await b.withdraw(c, 900n)];
      await was.voided(lie.id, lie.ledger, [
        ['world', 900],
        ['suspense', -900],
      ]);
      await db.query('UPDATE withdrawals SET unfunded = 900 WHERE id = $1', [second.id]);
      // The one that was marked had been signed before, and is made after all.
      await db.query(`CREATE FUNCTION times_undone(w UUID) RETURNS INT LANGUAGE sql AS 'SELECT 0'`);
      expect(await b.ingest([b.payoutEvent(second, second.nonce)])).toEqual(['settled']);
      await db.query('DROP FUNCTION times_undone(UUID)');
      // They bring 900 more, have been paid that by a database that was lost, and are charged for it.
      await b.deposit(c, 900n);
      const event = b.event({ from: b.tenant.account, to: 'G', amount: 900n, spentNonces: [5n] });
      expect(await b.ingest([event])).toEqual(['unexpected']);
      await was.adjusted(c.id, 'suspense', 900);
      await upgrade();
      expect(await checkInvariants(db)).toEqual([]);
      await db.query(
        'UPDATE tenants SET withdrawals_paused_at = NULL, withdrawals_paused_reason = NULL',
      );
      expect(await owedBy(db, first.accountId)).toBe(900n);
      expect(await sendingStopped(db, first.id)).toBe('its money never arrived');
      b.ledger += 5;
      await b.ingest([]);
      await expect(b.attempt(await b.reload(first))).rejects.toThrow('attempt refused');
    });
  });

  it('is what it was, as it was found out then', async () => {
    await before(19, async (db, b, _, upgrade) => {
      const { was, c, lie } = await forgotten(db, b, 850n);
      await was.adjusted(c.id, 'suspense', 900);
      await upgrade();
      // It was said of nothing, and is not the amount of anything.
      expect((await listLosses(db, b.tenant.id)).map((l) => [l.what, l.short, l.owed])).toEqual([
        ['outflow', 850n, 0n],
      ]);
      const { rows } = await db.query<{ target: string; detail: object }>(
        `SELECT l.target, l.detail FROM audit_log l WHERE l.action = 'event.settled_before'`,
      );
      const { rows: which } = await db.query<{ id: string }>(
        'SELECT id FROM chain_events WHERE event_id = $1',
        [lie.id],
      );
      expect(rows).toEqual([{ target: which[0]!.id, detail: { covered: '900', paid: '900' } }]);
    });
  });
});

it('what was found is an object, whatever somebody had written', async () => {
  await before(22, async (db, b, _, upgrade) => {
    for (const detail of ['null', '5', '[]', '{"events":[]}']) {
      await db.query(
        `INSERT INTO reconciliations (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status,
                                      detail)
         VALUES ($1, $2, 1000, 1, 2, 'mismatch', $3)`,
        [b.tenant.id, b.asset.id, detail],
      );
    }
    await upgrade();
    const { rows } = await db.query<{ detail: object }>(
      'SELECT detail FROM reconciliations ORDER BY id',
    );
    expect(rows.map((r) => r.detail)).toEqual([{}, {}, {}, { events: [] }]);
  });
});

it('what is longer than it may be now is as it was', async () => {
  await before(20, async (db, b, _, upgrade) => {
    await audit(db, b.tenant.id, {
      actor: 'cli:ops',
      action: 'ledger.adjusted',
      target: 'x',
      detail: { reason: 'x'.repeat(300_000) },
    });
    await db.query('UPDATE tenants SET name = $2 WHERE id = $1', [b.tenant.id, 'A'.repeat(5_000)]);
    await upgrade();
    const { rows } = await db.query<{ long: boolean }>(
      `SELECT length(detail ->> 'reason') = 300000 AS long FROM audit_log WHERE target = 'x'`,
    );
    expect(rows).toEqual([{ long: true }]);
    // What is new is not.
    await expect(
      db.query('UPDATE tenants SET name = $2 WHERE id = $1', [b.tenant.id, 'B'.repeat(5_000)]),
    ).rejects.toThrow('too long for tenants');
  });
});

it('a key that is valid for longer than there are dates is valid for as long as there are', async () => {
  await before(20, async (db, b, _, upgrade) => {
    await db.query(
      `INSERT INTO api_keys (id, tenant_id, name, prefix, hash, scopes, expires_at)
       VALUES (gen_random_uuid(), $1, 'backend', 'mxl', 'x', '{read}', '10238-01-01')`,
      [b.tenant.id],
    );
    await db.query(`UPDATE tenants SET webhook_secret_prev_until = '99999-01-01' WHERE id = $1`, [
      b.tenant.id,
    ]);
    await upgrade();
    const { rows } = await db.query<{ year: number }>(
      'SELECT EXTRACT(YEAR FROM expires_at)::int AS year FROM api_keys',
    );
    expect(rows).toEqual([{ year: 9998 }]);
    await expect(
      createApiKey(db, {
        tenantId: b.tenant.id,
        name: 'x',
        scopes: ['read'],
        expiresAt: new Date('9999-12-31'),
      }),
    ).rejects.toThrow('valid for that long');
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

it('requests from before allowances stay as they were, and allowances can be asked for after', async () => {
  const name = `upgrade_${randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(inject('databaseUrl'));
  url.pathname = `/${name}`;
  const db = new Database(url.href);
  try {
    // As 0030 had it. (What this build grants is about columns that come later.)
    await expect(migrate(db, await only(30))).rejects.toThrow('per_period');
    const tenant = await db.tx((tx) =>
      createTenant(tx, { name: 'Acme', account: contractId(), startLedger: 1_000 }),
    );
    const asset = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: tenant.id,
        contract: contractId(),
        code: 'USDC',
        issuer: Keypair.random().publicKey(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: 1_000,
      }),
    );
    const b = { tenant, asset };
    const upgrade = async () => void (await migrate(db, MIGRATIONS));
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO customer_accounts (tenant_id, external_ref, muxed_id)
       VALUES ($1, 'ada', 1000000042) RETURNING id`,
      [b.tenant.id],
    );
    const account = rows[0]!.id;
    await db.query(`UPDATE customer_accounts SET kind = 'passkey', address = $2 WHERE id = $1`, [
      account,
      contractId(),
    ]);
    const ask = (kind: string, columns: string[] = [], values: unknown[] = []) =>
      db.query<{ id: string }>(
        `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash,
                                       expires_at${columns.map((c) => `, ${c}`).join('')})
         VALUES ($1, $2, $3, sha256(random()::text::bytea), now() + interval '1 hour'
                 ${values.map((_, i) => `, $${i + 4}`).join('')})
         RETURNING id`,
        [b.tenant.id, account, kind, ...values],
      );
    await ask('set_up');
    await ask('add_device');
    const paid = (
      await ask(
        'payment',
        ['asset_id', 'amount', 'destination'],
        [b.asset.id, '25', Keypair.random().publicKey()],
      )
    ).rows[0]!.id;
    await db.query(
      `UPDATE signing_requests SET status = 'submitted', challenge = sha256('c'),
              entry = 'e', expiration_ledger = 9 WHERE id = $1`,
      [paid],
    );
    await db.query(`UPDATE signing_requests SET status = 'confirmed' WHERE id = $1`, [paid]);
    const was = (await db.query('SELECT * FROM signing_requests ORDER BY id')).rows;

    await upgrade();
    const now = (await db.query('SELECT * FROM signing_requests ORDER BY id')).rows;
    expect(now).toEqual(
      was.map((r) => ({
        ...r,
        per_period: null,
        period_seconds: null,
        spender: null,
        valid_until: null,
        rule_id: null,
        allowance_id: null,
      })),
    );
    // An allowance carries its limits; a payment carries none of them; there is no other kind.
    const spender = Keypair.random().publicKey();
    const limits = ['asset_id', 'amount', 'destination', 'per_period', 'period_seconds', 'spender'];
    const to = Keypair.random().publicKey();
    await expect(
      ask('allowance', limits, [b.asset.id, '25', to, '50', 3_600, spender]),
    ).resolves.toBeTruthy();
    await expect(
      ask('allowance', limits, [b.asset.id, '25', to, '24', 3_600, spender]),
    ).rejects.toThrow('signing_requests_payment');
    await expect(
      ask(
        'payment',
        ['asset_id', 'amount', 'destination', 'spender'],
        [b.asset.id, '25', to, spender],
      ),
    ).rejects.toThrow('signing_requests_payment');
    await expect(ask('wire')).rejects.toThrow('signing_requests_kind_check');
  } finally {
    await db.close();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
});
