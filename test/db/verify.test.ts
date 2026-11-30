/**
 * `muxledger verify` derives everything again without relying on the triggers. Here they are
 * out of the way, and it has to find what they would have refused.
 */
import { randomUUID } from 'node:crypto';
import {
  assetTotals,
  assignSuspense,
  audit,
  type Customer,
  checkInvariants,
  type Database,
  recordReconciliation,
  reinstateEvent,
  transfer,
  voidEvent,
} from '@muxledger/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase } from '../helpers/db.js';
import { accountAddress, Books } from '../helpers/fixtures.js';

let db: Database;
let owner: Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ db, owner, drop } = await createDatabase(inject('databaseUrl')));
  await owner.query(
    `CREATE OR REPLACE FUNCTION entry_follows(e ledger_entries, account ledger_accounts)
     RETURNS BOOLEAN LANGUAGE sql AS 'SELECT true'`,
  );
  await owner.query('ALTER TABLE chain_events DISABLE TRIGGER chain_event_booked');
});
afterAll(() => drop());

const found = async (b: Books) =>
  [...new Set((await checkInvariants(db, b.tenant.id)).map((v) => v.invariant))].sort();

const PLACE = 'every entry is on the account, and of the amount, that follows from what happened';
const ONCE = 'what happened once is booked once, on two accounts';
const WORLD = 'world moved only for what came from the chain';

async function account(b: Books, who: Customer | 'world' | 'suspense' | 'fees'): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `SELECT id FROM ledger_accounts WHERE asset_id = $1 AND (customer_id::text = $2 OR kind = $2)`,
    [b.asset.id, typeof who === 'string' ? who : who.id],
  );
  return rows[0]!.id;
}

/** Entries written by somebody who found a way around the triggers. */
async function write(
  b: Books,
  reason: string,
  legs: [account: string, amount: bigint][],
  ref: { type?: string; id?: string; ledger?: number } = {},
) {
  const txn = randomUUID();
  await owner.tx(async (tx) => {
    for (const [id, amount] of legs) {
      await tx.query(
        `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason,
                                     ref_type, ref_id, ledger_seq)
         VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)`,
        [
          b.tenant.id,
          txn,
          id,
          amount.toString(),
          reason,
          ref.type ?? null,
          ref.id ?? null,
          ref.ledger ?? null,
        ],
      );
    }
  });
}

const eventRow = async (b: Books, eventId: string) =>
  (
    await owner.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, eventId],
    )
  ).rows[0]!.id;

async function scene() {
  const b = await Books.create(db);
  const [victim, thief] = [await b.customer(), await b.customer()];
  const deposit = await b.deposit(victim, 1_000n);
  await b.deposit(thief, 1n);
  expect(await found(b)).toEqual([]);
  return { b, victim, thief, deposit };
}

describe('verify finds', () => {
  it.each([
    ['deposit', undefined],
    ['withdrawal', undefined],
    ['outflow', undefined],
    ['assignment', undefined],
    ['fee', undefined],
    ['opening', undefined],
    ['deposit', 'chain_event'],
    ['withdrawal', 'withdrawal'],
  ])('%s entries (of %s) that take from one customer for another', async (reason, type) => {
    const { b, victim, thief } = await scene();
    const legs: [string, bigint][] = [
      [await account(b, victim), -900n],
      [await account(b, thief), 900n],
    ];
    await write(b, reason, legs, type ? { type, id: 'no-such-thing' } : {});
    expect(await found(b)).toContain(PLACE);
  });

  it('a deposit that was booked twice, or to two customers', async () => {
    const { b, victim, thief, deposit } = await scene();
    const ref = {
      type: 'chain_event',
      id: await eventRow(b, deposit.id),
      ledger: deposit.ledger,
    };
    await write(
      b,
      'deposit',
      [
        [await account(b, 'world'), -1_000n],
        [await account(b, victim), 1_000n],
      ],
      ref,
    );
    expect(await found(b)).toContain(ONCE);
    await write(
      b,
      'deposit',
      [
        [await account(b, 'world'), -1_000n],
        [await account(b, thief), 1_000n],
      ],
      ref,
    );
    expect(await found(b)).toContain(PLACE);
  });

  it('legs that were added to a deposit', async () => {
    const { b, victim, thief, deposit } = await scene();
    const ref = { type: 'chain_event', id: await eventRow(b, deposit.id), ledger: deposit.ledger };
    await write(
      b,
      'deposit',
      [
        [await account(b, victim), -5n],
        [await account(b, thief), 5n],
      ],
      ref,
    );
    expect(await found(b)).toEqual(expect.arrayContaining([PLACE, ONCE]));
  });

  it('an assignment that was paid by another customer, instead of suspense', async () => {
    const { b, victim, thief } = await scene();
    const stray = await b.deposit(null, 500n);
    await db.tx((tx) =>
      assignSuspense(tx, b.tenant.id, { id: stray.id, customerId: thief.id, actor: 'x' }),
    );
    expect(await found(b)).toEqual([]);
    await write(
      b,
      'assignment',
      [
        [await account(b, victim), -500n],
        [await account(b, thief), 500n],
      ],
      { type: 'chain_event', id: await eventRow(b, stray.id) },
    );
    expect(await found(b)).toEqual(expect.arrayContaining([PLACE, ONCE]));
  });

  it('a deposit in suspense that went to a customer', async () => {
    const { b, thief } = await scene();
    await owner.query('ALTER TABLE chain_events DISABLE TRIGGER chain_event_whole');
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
         op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, closed_at, status,
         detail)
       VALUES ($1, 'x', 'in', 'transfer', $2, 'x', 0, 0, $3, $4, 'G', $5, 70, now(), 'suspense',
               'no_id') RETURNING id`,
      [b.tenant.id, b.ledger, b.asset.contract, b.asset.id, b.tenant.account],
    );
    await owner.query('ALTER TABLE chain_events ENABLE TRIGGER chain_event_whole');
    await write(
      b,
      'deposit',
      [
        [await account(b, 'world'), -70n],
        [await account(b, thief), 70n],
      ],
      { type: 'chain_event', id: rows[0]!.id, ledger: b.ledger },
    );
    expect(await found(b)).toContain(PLACE);
  });

  it('an outflow that a customer paid for, and a fee that was taken twice', async () => {
    const { b, victim } = await scene();
    const out = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 5n,
      spentNonces: [],
    });
    await b.ingest([out]);
    expect(await found(b)).toEqual([]);
    const ref = { type: 'chain_event', id: await eventRow(b, out.id), ledger: out.ledger };
    await write(
      b,
      'outflow',
      [
        [await account(b, victim), -5n],
        [await account(b, 'world'), 5n],
      ],
      ref,
    );
    expect(await found(b)).toEqual(expect.arrayContaining([PLACE, ONCE]));

    const second = await scene();
    const w = await second.b.withdraw(second.victim, 10n, { fee: 2n });
    const { nonce } = await second.b.attempt(w);
    await second.b.ingest([second.b.payoutEvent(w, nonce)]);
    expect(await found(second.b)).toEqual([]);
    await write(
      second.b,
      'fee',
      [
        [await account(second.b, second.victim), -2n],
        [await account(second.b, 'fees'), 2n],
      ],
      { type: 'withdrawal', id: w.id },
    );
    expect(await found(second.b)).toContain(ONCE);
  });

  it('world that moved without the chain', async () => {
    const { b, victim } = await scene();
    await owner.query('ALTER TABLE ledger_entries DISABLE TRIGGER ledger_entry_apply');
    await owner.query('ALTER TABLE ledger_entries ENABLE TRIGGER ledger_entry_apply');
    await write(
      b,
      'deposit',
      [
        [await account(b, 'world'), -9n],
        [await account(b, victim), 9n],
      ],
      { type: 'chain_event', id: '0', ledger: 1_001 },
    );
    expect(await found(b)).toEqual(expect.arrayContaining([PLACE, WORLD]));
  });

  it('whatever was changed about an entry', async () => {
    const { b, victim, thief } = await scene();
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, {
        from: victim.id,
        to: thief.id,
        asset: b.asset.id,
        amount: 1n,
      }),
    );
    const { rows } = await owner.query<{ id: string }>(
      'SELECT id FROM ledger_entries WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1',
      [b.tenant.id],
    );
    const changes: [string, string][] = [
      ['amount', 'amount + 1'],
      ['balance_after', 'balance_after + 1'],
      ['reason', `'adjust'`],
      ['ref_type', `'x'`],
      ['ref_id', `'x'`],
      ['ledger_seq', '5'],
      ['note', `'x'`],
      ['txn_id', 'gen_random_uuid()'],
      ['created_at', `created_at + interval '1 second'`],
      ['hash', `'\\x00'`],
      ['id', 'id + 1000000'],
    ];
    for (const [column, value] of changes) {
      const violations = await owner
        .tx(async (tx) => {
          await tx.query('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
          await tx.query(`UPDATE ledger_entries SET ${column} = ${value} WHERE id = $1`, [
            rows[0]!.id,
          ]);
          throw new Found(await checkInvariants(tx, b.tenant.id));
        })
        .catch((error: unknown) => {
          if (error instanceof Found) return error.violations.map((v) => v.invariant);
          throw error;
        });
      expect(violations, column).toContain('every entry is the one that was written');
    }
  });

  it('a signature that is said to have landed, of a payout that was not made', async () => {
    const { b, victim } = await scene();
    const w = await b.withdraw(victim, 10n);
    const { id } = await b.attempt(w);
    const violations = await owner
      .tx(async (tx) => {
        for (const table of ['withdrawals', 'withdrawal_attempts']) {
          await tx.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
        }
        await tx.query(`UPDATE withdrawal_attempts SET state = 'landed' WHERE id = $1`, [id]);
        await tx.query(`UPDATE withdrawals SET status = 'pending' WHERE id = $1`, [w.id]);
        throw new Found(await checkInvariants(tx, b.tenant.id));
      })
      .catch((error: unknown) => (error as Found).violations.map((v) => v.invariant));
    expect(violations).toEqual([
      'every confirmed withdrawal has exactly one settling event and one landed attempt',
    ]);
  });

  it.each(['covered_before', 'paid_before'])(
    'what is said to have been settled before (%s)',
    async (column) => {
      const { b, victim, thief, deposit } = await scene();
      await db.tx((tx) =>
        transfer(tx, b.tenant.id, {
          from: victim.id,
          to: thief.id,
          asset: b.asset.id,
          amount: 400n,
        }),
      );
      await db.tx((tx) =>
        voidEvent(tx, b.tenant.id, {
          eventId: deposit.id,
          direction: 'in',
          reason: 'x',
          actor: 'cli:ops',
        }),
      );
      expect(await found(b)).toEqual([]);
      const violations = await owner
        .tx(async (tx) => {
          await tx.query('ALTER TABLE chain_events DISABLE TRIGGER USER');
          await tx.query(`UPDATE chain_events SET ${column} = 400 WHERE event_id = $1`, [
            deposit.id,
          ]);
          throw new Found(await checkInvariants(tx, b.tenant.id));
        })
        .catch((error: unknown) => (error as Found).violations.map((v) => v.invariant));
      expect(violations).toEqual([
        'what was settled before there were names for it is what was found then',
      ]);
    },
  );

  it('a transaction that is about two things', async () => {
    const { b, victim, thief } = await scene();
    const [from, to] = [await account(b, victim), await account(b, thief)];
    const violations = await owner
      .tx(async (tx) => {
        await tx.query('ALTER TABLE ledger_entries DISABLE TRIGGER ledger_txn_balanced');
        for (const [id, amount, reason] of [
          [from, '-5', 'transfer'],
          [to, '5', 'adjust'],
        ] as const) {
          await tx.query(
            `INSERT INTO ledger_entries (tenant_id, txn_id, account_id, amount, balance_after, reason)
             VALUES ($1, '01a22486-e85e-78ea-bf5f-3e22ded88d29', $2, $3, 0, $4)`,
            [b.tenant.id, id, amount, reason],
          );
        }
        throw new Found(await checkInvariants(tx, b.tenant.id));
      })
      .catch((error: unknown) => (error as Found).violations.map((v) => v.invariant));
    expect(violations).toContain('every transaction is about one thing');
  });

  describe('of a deposit that was undone,', () => {
    /** Of 1000, 400 had been spent. */
    async function undone() {
      const s = await scene();
      const { b, victim, thief, deposit } = s;
      await db.tx((tx) =>
        transfer(tx, b.tenant.id, {
          from: victim.id,
          to: thief.id,
          asset: b.asset.id,
          amount: 400n,
        }),
      );
      await db.tx((tx) =>
        voidEvent(tx, b.tenant.id, {
          eventId: deposit.id,
          direction: 'in',
          reason: 'x',
          actor: 'cli:ops',
        }),
      );
      expect(await found(b)).toEqual([]);
      const ref = { type: 'chain_event', id: await eventRow(b, deposit.id) };
      const suspense = await account(b, 'suspense');
      const of = { victim: await account(b, victim), thief: await account(b, thief) };
      return { ...s, ref, suspense, of };
    }

    it('what somebody else pays back', async () => {
      const { b, ref, suspense, of, deposit } = await undone();
      const back = (from: string) =>
        write(
          b,
          'repayment',
          [
            [from, -100n],
            [suspense, 100n],
          ],
          ref,
        );
      await back(of.thief);
      const CHARGED = 'whoever has borne what others had spent was charged by somebody';
      expect(await found(b)).toEqual([CHARGED]);
      const charged = (amount: string) =>
        audit(db, b.tenant.id, {
          actor: 'cli:ops',
          action: 'ledger.adjusted',
          target: randomUUID(),
          detail: { settled: [{ event_id: deposit.id, amount }] },
        });
      await charged('99');
      expect(await found(b)).toEqual([CHARGED]);
      await charged('1');
      expect(await found(b)).toEqual([]);
      // But not more than was lost.
      await charged('301');
      await write(
        b,
        'repayment',
        [
          [of.thief, -301n],
          [suspense, 301n],
        ],
        ref,
      );
      expect(await found(b)).toEqual(['nobody has borne more of something than was lost']);
    });

    it('what is paid back that was not owed', async () => {
      const { b, ref, suspense, of, victim } = await undone();
      await b.deposit(victim, 500n);
      const back = (amount: bigint) =>
        write(
          b,
          'repayment',
          [
            [of.victim, -amount],
            [suspense, amount],
          ],
          ref,
        );
      await back(400n);
      expect(await found(b)).toEqual([]);
      await back(1n);
      expect(await found(b)).toEqual(['nobody has borne more of something than was lost']);
    });

    it('what is paid back the wrong way round, or of something else', async () => {
      const { b, ref, suspense, of } = await undone();
      await write(
        b,
        'repayment',
        [
          [of.victim, 5n],
          [suspense, -5n],
        ],
        ref,
      );
      expect(await found(b)).toEqual([PLACE]);
      const other = await scene();
      await write(
        other.b,
        'repayment',
        [
          [await account(other.b, other.victim), -5n],
          [await account(other.b, 'suspense'), 5n],
        ],
        { type: 'chain_event', id: await eventRow(other.b, other.deposit.id) },
      );
      expect(await found(other.b)).toContain(PLACE);
    });

    it('what was taken from a customer whose it was not', async () => {
      const { b, ref, of } = await undone();
      await write(
        b,
        'void',
        [
          [of.thief, -7n],
          [await account(b, 'suspense'), 7n],
        ],
        ref,
      );
      expect(await found(b)).toContain(PLACE);
    });
  });

  describe('of a payout that turned out not to have been made,', () => {
    async function reopened() {
      const { b, victim, thief } = await scene();
      const w = await b.withdraw(victim, 10n, { fee: 2n });
      const { nonce } = await b.attempt(w);
      const lie = b.payoutEvent(w, nonce);
      await b.ingest([lie]);
      const which = { eventId: lie.id, direction: 'out', reason: 'x', actor: 'cli:ops' } as const;
      await db.tx((tx) => voidEvent(tx, b.tenant.id, which));
      expect(await found(b)).toEqual([]);
      const ref = { type: 'chain_event', id: await eventRow(b, lie.id), ledger: lie.ledger };
      return { b, victim, thief, w, nonce, lie, ref };
    }
    const WHOLE = 'every confirmed withdrawal was debited exactly once, with its fee';
    const BACK = 'what a payout cost came back when it turned out not to have been made';

    it('what did not come back to whom it was taken from', async () => {
      const { b, victim, thief, ref } = await reopened();
      await write(
        b,
        'void',
        [
          [await account(b, victim), -12n],
          [await account(b, thief), 12n],
        ],
        ref,
      );
      expect(await found(b)).toEqual([PLACE, BACK].sort());
    });

    it('a second time that it was made, if it is booked twice', async () => {
      const { b, victim, w, nonce } = await reopened();
      await b.ingest([b.payoutEvent(w, nonce)]);
      expect((await b.reload(w)).status).toBe('confirmed');
      expect(await found(b)).toEqual([]);
      await write(
        b,
        'withdrawal',
        [
          [await account(b, victim), -10n],
          [await account(b, 'world'), 10n],
        ],
        { type: 'withdrawal', id: w.id, ledger: b.ledger },
      );
      expect(await found(b)).toEqual(expect.arrayContaining([ONCE, WHOLE]));
    });

    it('that it stayed confirmed, or says that it was made elsewhere', async () => {
      const { b, w, nonce, lie } = await reopened();
      await b.ingest([b.payoutEvent(w, nonce)]);
      const seen = async (sql: string, ...values: unknown[]) =>
        owner
          .tx(async (tx) => {
            for (const table of ['withdrawals', 'chain_events', 'withdrawal_attempts']) {
              await tx.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
            }
            await tx.query(sql, values);
            throw new Found(await checkInvariants(tx, b.tenant.id));
          })
          .catch((error: unknown) => (error as Found).violations.map((v) => v.invariant));
      const EVENT = 'every settling event is the payout it settled';
      for (const change of ['settled_ledger = 5', `tx_hash = 'x'`]) {
        expect(await seen(`UPDATE withdrawals SET ${change} WHERE id = $1`, w.id)).toEqual([EVENT]);
      }
      expect(
        await seen(
          `UPDATE chain_events SET status = 'void' WHERE withdrawal_id = $1 AND event_id <> $2`,
          w.id,
          lie.id,
        ),
      ).toEqual(
        expect.arrayContaining([
          'every confirmed withdrawal has exactly one settling event and one landed attempt',
        ]),
      );
    });
  });

  it('what somebody has, and owes for', async () => {
    const { b, victim, thief, deposit } = await scene();
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, {
        from: victim.id,
        to: thief.id,
        asset: b.asset.id,
        amount: 400n,
      }),
    );
    const which = { eventId: deposit.id, direction: 'in', reason: 'x', actor: 'cli:ops' } as const;
    await db.tx((tx) => voidEvent(tx, b.tenant.id, which));
    await db.tx((tx) => reinstateEvent(tx, b.tenant.id, which));
    await b.ingest([deposit]);
    expect(await found(b)).toEqual([]);
    const violations = await owner
      .tx(async (tx) => {
        await tx.query('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
        await tx.query(`DELETE FROM ledger_entries WHERE reason = 'repayment'`);
        throw new Found(await checkInvariants(tx, b.tenant.id));
      })
      .catch((error: unknown) => (error as Found).violations.map((v) => v.invariant));
    expect(violations).toContain('nobody has what they owe for');
  });

  it('numbers that are none', async () => {
    const { b, victim } = await scene();
    const w = await b.withdraw(victim, 10n);
    const { rows: accounts } = await db.query<{ id: string }>(
      'SELECT id FROM ledger_accounts WHERE customer_id = $1',
      [victim.id],
    );
    for (const [table, constraint, set, id] of [
      ['withdrawals', 'withdrawals_sane', `amount = 'NaN'`, w.id],
      ['withdrawals', 'withdrawals_sane', `fee = 'NaN'`, w.id],
      ['ledger_accounts', 'ledger_accounts_sane', `held = 'NaN'`, accounts[0]!.id],
      ['ledger_accounts', 'ledger_accounts_sane', `balance = 'NaN'`, accounts[0]!.id],
      ['customers', 'customers_muxed_id_check', `muxed_id = 'NaN'`, victim.id],
    ] as const) {
      const found = await owner
        .tx(async (tx) => {
          await tx.query(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`);
          if (table === 'customers') {
            await tx.query('ALTER TABLE customers DROP CONSTRAINT customers_sane');
          }
          await tx.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
          await tx.query(`UPDATE ${table} SET ${set} WHERE id = $1`, [id]);
          throw new Found(await checkInvariants(tx, b.tenant.id));
        })
        .catch((error: unknown) => (error as Found).violations);
      expect(
        found.map((v) => v.invariant),
        set,
      ).toContain('every number is one');
    }
  });

  it('something that was ignored although it moved something', async () => {
    const { b } = await scene();
    const ignored = (ledger: number, amount: number, id: string) =>
      owner.query(
        `INSERT INTO chain_events (tenant_id, event_id, direction, event_type, ledger_seq, tx_hash,
           op_index, event_index, token_c, asset_id, from_addr, to_addr, amount, closed_at, status)
         VALUES ($1, $6, 'in', 'transfer', $2, $6, 0, 0, $3, $4, 'G', $5, $7, now(), 'ignored')`,
        [b.tenant.id, ledger, b.asset.contract, b.asset.id, b.tenant.account, id, amount],
      );
    await ignored(1_000, 5, 'a');
    await ignored(1_001, 0, 'b');
    expect(await found(b)).toEqual([]);
    await ignored(1_001, 5, 'c');
    expect(await found(b)).toEqual(['what was ignored moved nothing']);
  });

  it('an opening balance that nobody found', async () => {
    const b = await Books.create(db, { openingBalance: 500n });
    expect(await found(b)).toEqual([]);
    const open = async (amount: bigint) =>
      write(
        b,
        'opening',
        [
          [await account(b, 'world'), -amount],
          [await account(b, 'suspense'), amount],
        ],
        { type: 'asset', id: b.asset.id, ledger: 1_000 },
      );
    await open(1n);
    expect(await found(b)).toEqual(['an opening balance is the one that was found']);
    await open(-1n);
    expect(await found(b)).toEqual([]);
  });

  it('the order of entries that were written since there is one', async () => {
    const { b, victim } = await scene();
    const { rows } = await owner.query<{ first: string }>('SELECT first_ordered_entry() AS first');
    expect(rows[0]!.first).toBe('1');
    await b.deposit(victim, 5n);
    const violations = await owner
      .tx(async (tx) => {
        await tx.query('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
        const { rows: last } = await tx.query<{ id: string }>(
          'SELECT id FROM ledger_entries WHERE account_id = $1 ORDER BY id DESC LIMIT 2',
          [await account(b, victim)],
        );
        await tx.query('UPDATE ledger_entries SET id = -1 WHERE id = $1', [last[0]!.id]);
        throw new Found(await checkInvariants(tx, b.tenant.id));
      })
      .catch((error: unknown) => (error as Found).violations.map((v) => v.invariant));
    expect(violations).toContain('every entry has the balance that follows from those before it');
  });
});

class Found extends Error {
  constructor(readonly violations: { invariant: string }[]) {
    super('found');
  }
}

describe('reconciliation finds', () => {
  /** Sets what only triggers set. */
  const set = (sql: string, params: unknown[]) =>
    owner.tx(async (tx) => {
      await tx.query('ALTER TABLE ledger_accounts DISABLE TRIGGER USER');
      await tx.query(sql, params);
      await tx.query('ALTER TABLE ledger_accounts ENABLE TRIGGER USER');
    });
  const judge = (b: Books, onChain: bigint) =>
    recordReconciliation(db, b.asset, { onChain, ledgerSeq: b.ledger });

  it('holds that belong to no payout', async () => {
    const { b, victim } = await scene();
    expect(await judge(b, 1_001n)).toMatchObject({ status: 'ok' });
    await set('UPDATE ledger_accounts SET held = held + 1 WHERE id = $1', [
      await account(b, victim),
    ]);
    expect(await judge(b, 1_001n)).toMatchObject({
      status: 'mismatch',
      difference: 0n,
      detail: { errors: ['holds are 1, open withdrawals 0'] },
    });
  });

  it('balances that come from nowhere', async () => {
    const { b, thief } = await scene();
    await set('UPDATE ledger_accounts SET balance = balance + 7 WHERE id = $1', [
      await account(b, thief),
    ]);
    expect(await judge(b, 1_001n)).toMatchObject({
      status: 'mismatch',
      detail: { errors: ['account balances sum to 7, not zero'] },
    });
    expect((await assetTotals(db, b.tenant.id, b.asset.id)).customers).toBe(1_008n);
  });
});
