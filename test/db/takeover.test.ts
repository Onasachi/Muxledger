/**
 * Whoever took over one service has its role in the database, and can write what they like as
 * far as that goes. The RPC that the reconciler asks is honest, and so are the other services.
 */
import {
  accountId,
  checkInvariants,
  type Database,
  getCursor,
  isBacked,
  type PoolEvent,
  rewindCursor,
  transfer,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { endOfLedgerCursor, formatEventId, startOfLedger } from '@muxledger/stellar';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { accountAddress } from '../helpers/fixtures.js';
import {
  accountsOf,
  availableOf,
  balanceOf,
  complaints,
  follows,
  happens,
  insertEvent,
  insertLegs,
  isHonestAgain,
  look,
  passes,
  type Queries,
  type Scene,
  saysOf,
  scene,
  verdict,
} from '../helpers/two-rpcs.js';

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

const undo = (s: Scene, eventId: string, direction: 'in' | 'out' = 'in') =>
  db.tx((tx) =>
    voidEvent(tx, s.b.tenant.id, { eventId, direction, reason: 'INC-30', actor: 'cli:ops' }),
  );
/** Another event, of a ledger that has not come yet. */
const inLedger = (event: PoolEvent, ledger: number, tx = 1): PoolEvent => ({
  ...event,
  ledger,
  id: formatEventId({ ledger, tx, op: 0, event: 0 }),
});
const confirm = async (tx: Queries, w: Withdrawal, payout: PoolEvent) => {
  await tx.query(
    `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3 WHERE id = $1`,
    [w.id, payout.txHash, payout.ledger],
  );
  await tx.query(
    `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2, closed_at = now()
      WHERE withdrawal_id = $1 AND state = 'live'`,
    [w.id, payout.txHash],
  );
};
/** A payout of the thief's own money, which is signed. */
async function signedPayout(s: Scene, amount = 600n) {
  const { b, thief, ingest } = s;
  happens(s, b.event({ amount, toMuxedId: thief.muxedId }));
  await ingest.pollOnce();
  expect(await verdict(s)).toMatchObject({ status: 'ok' });
  const w = await b.withdraw(thief, amount);
  await verdict(s);
  expect(await look(as('withdrawals'), s, w.id)).toBe(1);
  return b.reload(w);
}

describe('the ingestor', () => {
  it('cannot put a payout and a deposit into one transaction, and leave out whose they are', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    const w = await signedPayout(s);
    const payout = b.payoutEvent(w, w.nonce);
    const deposit = b.event({ amount: 600n, toMuxedId: victim.muxedId });
    happens(s, payout, deposit);
    const { world, of } = await accountsOf(s);
    const { withdrawal, received } = {
      withdrawal: { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: payout.ledger },
      received: { reason: 'deposit', type: 'chain_event', ledger: deposit.ledger },
    };
    const book = (legs: (row: string) => Parameters<typeof insertLegs>[2]) =>
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, payout, {
          status: 'settled',
          customer: thief.id,
          withdrawal: w.id,
          nonces: [w.nonce],
        });
        await confirm(tx, w, payout);
        const row = await insertEvent(tx, b, deposit, { status: 'credited', customer: victim.id });
        await insertLegs(tx, b, legs(row));
      });
    // Both happened, as both RPCs say. The total is right, and so is every event.
    await expect(
      book((id) => [
        { ...withdrawal, account: world, amount: 600n },
        { ...received, id, account: world, amount: -600n },
      ]),
    ).rejects.toThrow(/was not entered|is about more than one thing/);
    await expect(
      book((id) => [
        { ...withdrawal, account: of(thief), amount: -600n },
        { ...received, id, account: of(victim), amount: 600n },
      ]),
    ).rejects.toThrow(/was not entered|is about more than one thing/);
    // Not even if nothing is missing.
    await expect(
      book((id) => [
        { ...withdrawal, account: world, amount: 600n },
        { ...withdrawal, account: of(thief), amount: -600n },
        { ...received, id, account: world, amount: -600n },
        { ...received, id, account: of(victim), amount: 600n },
      ]),
    ).rejects.toThrow('is about more than one thing');
    // Nor if each transaction is about one thing, and the rest is missing.
    await expect(book(() => [])).rejects.toThrow(/was not entered|has not settled/);
    await expect(
      book(() => [
        { ...withdrawal, account: world, amount: 600n },
        { ...withdrawal, account: of(thief), amount: -600n },
      ]),
    ).rejects.toThrow('the deposit of event');
    expect((await b.reload(w)).status).toBe('submitted');

    // Booked as what they are, they are fine.
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect([await balanceOf(s, victim), await balanceOf(s, thief)]).toEqual([1_600n, 0n]);
  });

  it('cannot take from one payout for somebody else, so that the total does not move', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    happens(s, b.event({ amount: 1n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const theirs = await b.withdraw(victim, 600n);
    const { world, of } = await accountsOf(s);
    const lie = b.payoutEvent(theirs, theirs.nonce);
    const gift = b.event({ amount: 600n, toMuxedId: thief.muxedId });
    const book = (whole: boolean) =>
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, lie, {
          status: 'settled',
          customer: victim.id,
          withdrawal: theirs.id,
          nonces: [theirs.nonce],
        });
        await confirm(tx, theirs, lie);
        await tx.query(
          `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
             expiration_ledger, func_xdr, auth_xdr, state, outcome, tx_hash, closed_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $5, $5, '', '', 'landed', 'found', $4, now())`,
          [b.tenant.id, theirs.id, theirs.nonce.toString(), lie.txHash, lie.ledger],
        );
        const row = await insertEvent(tx, b, gift, { status: 'credited', customer: thief.id });
        const paid = {
          reason: 'withdrawal',
          type: 'withdrawal',
          id: theirs.id,
          ledger: lie.ledger,
        };
        const got = { reason: 'deposit', type: 'chain_event', id: row, ledger: gift.ledger };
        if (whole) {
          await insertLegs(tx, b, [
            { ...paid, account: of(victim), amount: -600n },
            { ...paid, account: world, amount: 600n },
          ]);
          await insertLegs(tx, b, [
            { ...got, account: world, amount: -600n },
            { ...got, account: of(thief), amount: 600n },
          ]);
        } else {
          await insertLegs(tx, b, [
            { ...paid, account: of(victim), amount: -600n },
            { ...got, account: of(thief), amount: 600n },
          ]);
        }
      });
    await expect(book(false)).rejects.toThrow(/was not entered|is about more than one thing/);
    // With everything that follows from it, it moves the books, and they have to be proven again.
    await book(true);
    const w = await b.withdraw(thief, 600n);
    expect(w.requestedLedger).toBe(gift.ledger);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    passes(s, b.ledger + 1);
    await s.ingest.pollOnce();
    expect(await complaints(s)).toEqual([`not_on_chain ${lie.id}`, `not_on_chain ${gift.id}`]);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
  });

  it('cannot have a payout be over without having cost anything', async () => {
    const s = await scene(db);
    const { b, thief } = s;
    const w = await signedPayout(s);
    // It will land, or has landed.
    const payout = b.payoutEvent(w, w.nonce);
    const settled = {
      status: 'settled',
      customer: thief.id,
      withdrawal: w.id,
      nonces: [w.nonce],
    };
    const { world, of } = await accountsOf(s);
    const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: payout.ledger };
    const book = (work: (tx: Queries) => Promise<unknown>) =>
      as('ingestor').tx(async (tx) => {
        await work(tx);
      });
    // Confirmed, and nothing else.
    await expect(
      book(async (tx) => {
        await insertEvent(tx, b, payout, settled);
        await confirm(tx, w, payout);
      }),
    ).rejects.toThrow('was not entered');
    // The event, and the payout still open.
    await expect(book((tx) => insertEvent(tx, b, payout, settled))).rejects.toThrow(
      'has not settled its payout',
    );
    // In another ledger, or another transaction, than it was.
    for (const other of [
      { ...payout, ledger: payout.ledger + 1 },
      { ...payout, txHash: 'ff' },
    ]) {
      await expect(
        book(async (tx) => {
          await insertEvent(tx, b, payout, settled);
          await confirm(tx, w, other);
        }),
      ).rejects.toThrow('was not seen on the chain');
    }
    // Twice, with one debit.
    const second = { ...payout, eventIndex: 1, id: payout.id.replace(/0$/, '1') };
    await expect(
      book(async (tx) => {
        await insertEvent(tx, b, payout, settled);
        await insertEvent(tx, b, second, settled);
      }),
    ).rejects.toThrow('chain_events_settled');
    expect(await availableOf(s, thief)).toBe(0n);

    // Once, and whole, it is what happened. And not again.
    const entered = (tx: Queries) =>
      insertLegs(tx, b, [
        { ...paid, account: of(thief), amount: -600n },
        { ...paid, account: world, amount: 600n },
      ]);
    await book(async (tx) => {
      await insertEvent(tx, b, payout, settled);
      await confirm(tx, w, payout);
      await entered(tx);
    });
    await expect(book(entered)).rejects.toThrow('nothing happened that');
    await expect(
      book((tx) => insertEvent(tx, b, { ...payout, id: second.id, eventIndex: 1 }, settled)),
    ).rejects.toThrow('cannot be settled');
  });

  it('cannot leave out the fee of a payout', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 40n, { fee: 2n });
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const payout = b.payoutEvent(await b.reload(w), w.nonce);
    const { world, of } = await accountsOf(s);
    const fees = await db.tx((tx) =>
      accountId(tx, { tenantId: b.tenant.id, assetId: b.asset.id, kind: 'fees' }),
    );
    const book = (fee: boolean) =>
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, payout, {
          status: 'settled',
          customer: victim.id,
          withdrawal: w.id,
          nonces: [w.nonce],
        });
        await confirm(tx, w, payout);
        const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: payout.ledger };
        await insertLegs(tx, b, [
          { ...paid, account: of(victim), amount: -40n },
          { ...paid, account: world, amount: 40n },
        ]);
        if (!fee) return;
        const kept = { reason: 'fee', type: 'withdrawal', id: w.id };
        await insertLegs(tx, b, [
          { ...kept, account: of(victim), amount: -2n },
          { ...kept, account: fees, amount: 2n },
        ]);
      });
    await expect(book(false)).rejects.toThrow(`withdrawal ${w.id} was not entered`);
    await book(true);
    expect(await balanceOf(s, victim)).toBe(958n);
  });

  it('cannot name an event so that nobody looks for it there', async () => {
    const s = await scene(db);
    const { b, thief } = s;
    const w = await signedPayout(s);
    passes(s, b.ledger + 1);
    const { ledger } = b;
    const { world, of } = await accountsOf(s);
    const end = endOfLedgerCursor(ledger).split('-')[0]!;
    // After the last that a ledger can have, or with another place than it says.
    for (const [name, place] of [
      [`${end}-9999999999`, { opIndex: 4_095, eventIndex: 2_147_483_647 }],
      [`${end}-4294967295`, { opIndex: 4_095, eventIndex: 2_147_483_647 }],
      [`${end}-0000000000`, { opIndex: 4_095, eventIndex: 1 }],
      [`${end}-0000000000`, { opIndex: 0, eventIndex: 0 }],
      [`${startOfLedger(ledger + 1)}-0000000000`, { opIndex: 0, eventIndex: 0 }],
      [`${startOfLedger(ledger)}-000000000`, { opIndex: 0, eventIndex: 0 }],
      [`${startOfLedger(ledger)}-٠٠٠٠٠٠٠٠٠٠`, { opIndex: 0, eventIndex: 0 }],
    ] as const) {
      const lie = { ...b.payoutEvent(w, w.nonce), ledger, id: name, ...place };
      b.ledger = ledger;
      await expect(
        as('ingestor').tx(async (tx) => {
          await insertEvent(tx, b, lie, {
            status: 'settled',
            customer: thief.id,
            withdrawal: w.id,
            nonces: [w.nonce],
          });
          await confirm(tx, w, lie);
          const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger };
          await insertLegs(tx, b, [
            { ...paid, account: of(thief), amount: -600n },
            { ...paid, account: world, amount: 600n },
          ]);
        }),
        name,
      ).rejects.toThrow('is not of ledger');
    }
    // The last that it can have is looked for.
    const last = {
      ...b.event({ amount: 5n, toMuxedId: thief.muxedId }),
      ledger,
      id: `${end}-2147483647`,
      opIndex: 4_095,
      eventIndex: 2_147_483_647,
    };
    b.ledger = ledger;
    await as('ingestor').tx(async (tx) => {
      const id = await insertEvent(tx, b, last, { status: 'credited', customer: thief.id });
      const got = { reason: 'deposit', type: 'chain_event', id, ledger };
      await insertLegs(tx, b, [
        { ...got, account: world, amount: -5n },
        { ...got, account: of(thief), amount: 5n },
      ]);
    });
    await s.ingest.pollOnce();
    expect(await complaints(s)).toEqual([`not_on_chain ${last.id}`]);
  });

  it('cannot say later when a payout was made, or that its entries are of another ledger', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const payout = b.payoutEvent(await b.reload(w), w.nonce);
    happens(s, payout);
    const { world, of } = await accountsOf(s);
    const never = 2_000_000_000;
    await expect(
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, payout, {
          status: 'settled',
          customer: victim.id,
          withdrawal: w.id,
          nonces: [w.nonce],
        });
        await confirm(tx, w, payout);
        await tx.query('UPDATE withdrawals SET settled_ledger = $2 WHERE id = $1', [w.id, never]);
        const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: never };
        await insertLegs(tx, b, [
          { ...paid, account: of(victim), amount: -600n },
          { ...paid, account: world, amount: 600n },
        ]);
        await tx.query('UPDATE withdrawals SET settled_ledger = $2 WHERE id = $1', [
          w.id,
          payout.ledger,
        ]);
      }),
    ).rejects.toThrow(/terms cannot change|from here/);
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    for (const change of [
      'settled_ledger = 5',
      `tx_hash = 'ff'`,
      `lease_until = 'infinity'`,
      `updated_at = now()`,
    ]) {
      await expect(
        as('ingestor').query(`UPDATE withdrawals SET ${change} WHERE id = $1`, [w.id]),
        change,
      ).rejects.toThrow(/terms cannot change|from here/);
    }
  });

  it('cannot keep a payout from being looked at, or given up on', async () => {
    const s = await scene(db);
    const { b, victim, ingest } = s;
    const paid = await b.withdraw(victim, 600n);
    const open = await b.withdraw(victim, 1n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, paid.id)).toBe(1);
    await expect(
      as('ingestor').query(`UPDATE withdrawals SET lease_until = 'infinity' WHERE id = $1`, [
        open.id,
      ]),
    ).rejects.toThrow('from here');
    const live = await b.reload(paid);
    for (const change of [`closed_at = 'infinity'`, `tx_hash = 'x'`]) {
      await expect(
        as('ingestor').query(`UPDATE withdrawal_attempts SET ${change} WHERE withdrawal_id = $1`, [
          live.id,
        ]),
        change,
      ).rejects.toThrow('cannot be that from here');
    }
    happens(s, b.payoutEvent(live, live.nonce));
    await ingest.pollOnce();
    // Signatures that nobody has made.
    for (const [signed, until, func] of [
      [1, '2000000000', ''],
      [1, '9000000000000000000', ''],
      [b.ledger, String(b.ledger), 'f'],
      [b.ledger - 1, String(b.ledger - 1), ''],
    ] as const) {
      await expect(
        as('ingestor').query(
          `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
             expiration_ledger, func_xdr, auth_xdr, state, tx_hash, closed_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, '', 'landed',
                   (SELECT tx_hash FROM withdrawals WHERE id = $2), now())`,
          [b.tenant.id, live.id, live.nonce.toString(), signed, until, func],
        ),
        until,
      ).rejects.toThrow('cannot be that from here');
    }
    // And if there were some, they would not count.
    await db.query(
      `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
         expiration_ledger, func_xdr, auth_xdr, state, closed_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 1, 2000000000, '', '', 'landed', now())`,
      [b.tenant.id, live.id, live.nonce.toString()],
    );
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger - 200],
    );
    expect(await b.fail(open)).toBe('failed');
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE withdrawal_attempts DISABLE TRIGGER USER');
      await tx.query('DELETE FROM withdrawal_attempts WHERE expiration_ledger = 2000000000');
      await tx.query('ALTER TABLE withdrawal_attempts ENABLE TRIGGER USER');
    });
  });

  it('cannot leave out what an outflow spent', async () => {
    const s = await scene(db);
    const { b, victim, honest } = s;
    const w = await b.withdraw(victim, 600n);
    const paid = b.payoutEvent(w, w.nonce);
    happens(s, paid);
    const { world, suspense } = await accountsOf(s);
    await expect(
      as('ingestor').tx(async (tx) => {
        const id = await insertEvent(tx, b, paid, { status: 'unexpected' });
        const out = { reason: 'outflow', type: 'chain_event', id, ledger: paid.ledger };
        await insertLegs(tx, b, [
          { ...out, account: world, amount: 600n },
          { ...out, account: suspense, amount: -600n },
        ]);
      }),
    ).rejects.toThrow('cannot be unexpected');
    const deposit = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    await expect(
      as('ingestor').tx((tx) =>
        insertEvent(tx, b, deposit, { status: 'credited', customer: victim.id, nonces: [5n] }),
      ),
    ).rejects.toThrow('cannot be credited');
    expect(honest.events).toContain(paid);
  });

  it('cannot read backwards, or say that it is where it is not', async () => {
    const s = await scene(db);
    const { b } = s;
    await follows(s, 20);
    const at = b.ledger;
    const cursor = endOfLedgerCursor;
    for (const [name, ledger] of [
      ['x', 0],
      ['x', at],
      ['', at],
      [cursor(at - 1), at - 1],
      [cursor(at - 1), at],
      [cursor(at), at - 1],
      [cursor(at + 5), at],
      [cursor(at + 5), at + 3],
      [cursor(at + 5), at + 6],
      [`${cursor(at + 5)}0`, at + 5],
    ] as const) {
      await expect(
        as('ingestor').query(
          `UPDATE ingest_cursor SET cursor = $2, ledger_seq = $3
            WHERE tenant_id = $1 AND stream = 'main'`,
          [b.tenant.id, name, ledger],
        ),
        `${name} ${ledger}`,
      ).rejects.toThrow('reading cannot go to');
    }
    await follows(s, 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect((await getCursor(db, b.tenant.id, 'main')).ledgerSeq).toBe(b.ledger);
  });

  it('cannot name an event by another number that means the same', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const deposit = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, deposit);
    await s.ingest.pollOnce();
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, deposit.id],
    );
    const { world, of } = await accountsOf(s);
    for (const id of [rows[0]!.id, `0${rows[0]!.id}`, `+${rows[0]!.id}`, ` ${rows[0]!.id}`]) {
      const again = { reason: 'deposit', type: 'chain_event', id, ledger: deposit.ledger };
      await expect(
        as('ingestor').tx((tx) =>
          insertLegs(tx, b, [
            { ...again, account: world, amount: -5n },
            { ...again, account: of(victim), amount: 5n },
          ]),
        ),
        `"${id}"`,
      ).rejects.toThrow('nothing happened that');
    }
  });

  it('cannot hide things in a ledger that will never come', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    happens(s, b.event({ amount: 1n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const never = 2_000_000_000;
    const now = b.ledger;
    const theirs = await b.withdraw(victim, 600n);
    const lie = inLedger(b.payoutEvent(theirs, theirs.nonce), never, 1);
    const gift = inLedger(b.event({ amount: 600n, toMuxedId: thief.muxedId }), never, 2);
    b.ledger = now;
    const { world, of } = await accountsOf(s);
    await as('ingestor').tx(async (tx) => {
      await insertEvent(tx, b, lie, {
        status: 'settled',
        customer: victim.id,
        withdrawal: theirs.id,
        nonces: [theirs.nonce],
      });
      await confirm(tx, theirs, lie);
      await tx.query(
        `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
           expiration_ledger, func_xdr, auth_xdr, state, outcome, tx_hash, closed_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $5, $5, '', '', 'landed', 'found', $4, now())`,
        [b.tenant.id, theirs.id, theirs.nonce.toString(), lie.txHash, never],
      );
      const row = await insertEvent(tx, b, gift, { status: 'credited', customer: thief.id });
      const paid = { reason: 'withdrawal', type: 'withdrawal', id: theirs.id, ledger: never };
      const got = { reason: 'deposit', type: 'chain_event', id: row, ledger: never };
      await insertLegs(tx, b, [
        { ...paid, account: of(victim), amount: -600n },
        { ...paid, account: world, amount: 600n },
      ]);
      await insertLegs(tx, b, [
        { ...got, account: world, amount: -600n },
        { ...got, account: of(thief), amount: 600n },
      ]);
    });
    // Nothing that is asked for from now on is paid, and the reconciler says why, at once.
    const w = await b.withdraw(thief, 600n);
    expect(w.requestedLedger).toBe(never);
    // Nor can anybody say that it does not have to wait, as long as that is in the books.
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, now - 1, s.honest.ledger));
    expect((await b.reload(w)).requestedLedger).toBe(never);
    await db.query('UPDATE withdrawals SET requested_ledger = 0 WHERE id = $1', [w.id]);
    expect((await b.reload(w)).requestedLedger).toBe(never);
    await expect(
      db.query('UPDATE withdrawals SET requested_ledger = $2 WHERE id = $1', [w.id, never - 1]),
    ).rejects.toThrow('terms cannot change');
    await follows(s, 10);
    expect(await complaints(s)).toEqual([`not_on_chain ${lie.id}`, `not_on_chain ${gift.id}`]);
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);

    // The service is taken back, and what it did is undone.
    expect(await undo(s, gift.id)).toEqual({
      fromCustomer: 1n,
      suspense: -599n,
      unfunded: [w.id],
      reopened: null,
      madeIn: null,
    });
    expect(await complaints(s)).toEqual([`not_on_chain ${lie.id}`]);
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: theirs.id });
    await follows(s, 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // What the thief asked for still holds what they were given. The victim's is theirs again.
    expect(await b.fail(w)).toBe('failed');
    expect(await availableOf(s, victim)).toBe(400n);
    expect((await b.reload(theirs)).status).toBe('pending');
    await b.resume();
    // Neither what is asked for now waits for that ledger, nor what was asked for then.
    expect((await b.reload(w)).requestedLedger).toBeLessThanOrEqual(b.ledger);
    const later = await b.withdraw(victim, 1n);
    expect(later.requestedLedger).toBeLessThanOrEqual(b.ledger);
  });

  it('cannot stop payouts for good by claiming a ledger that will never come', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const before = await b.withdraw(victim, 1n);
    const never = 2_000_000_000;
    await as('ingestor').query(
      `UPDATE ingest_cursor SET ledger_seq = $2, cursor = $3, latest_ledger = $2, slack = 1e9
        WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, never, endOfLedgerCursor(never)],
    );
    const meanwhile = await b.withdraw(victim, 1n);
    expect(meanwhile.requestedLedger).toBe(never);
    expect(await verdict(s)).toMatchObject({ status: 'stale' });
    // The service is taken back, and somebody rewinds.
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, b.ledger - 1, s.honest.ledger));
    const { rows } = await db.query<{ slack: string; behind_ledger: string | null }>(
      `SELECT slack, behind_ledger FROM ingest_cursor WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id],
    );
    expect(rows[0]).toMatchObject({ slack: '20' });
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    for (const w of [before, meanwhile]) {
      expect((await b.reload(w)).requestedLedger).toBeLessThanOrEqual(b.ledger);
      expect(await isBacked(db, await b.reload(w), b.ledger)).toBe(true);
    }
    // Nobody else says that a payout has waited long enough.
    await follows(s, 5);
    const now = await b.withdraw(victim, 1n);
    expect(now.requestedLedger).toBe(b.ledger);
    for (const [w, what] of [
      [before, before.requestedLedger + 1],
      [before, before.requestedLedger - 1],
      [now, now.requestedLedger + 1],
      [now, now.requestedLedger - 1],
    ] as const) {
      await expect(
        db.query('UPDATE withdrawals SET requested_ledger = $2 WHERE id = $1', [w.id, what]),
        String(what),
      ).rejects.toThrow('terms cannot change');
    }
    // What can be asked for is that it waits no longer than it has to, and that is how long.
    await db.query('UPDATE withdrawals SET requested_ledger = 0 WHERE id = ANY($1)', [
      [before.id, now.id],
    ]);
    for (const w of [before, now]) {
      const { requestedLedger } = await b.reload(w);
      expect(requestedLedger).toBe(Math.min(w.requestedLedger, b.ledger));
    }
    for (const role of ['api', 'ingestor', 'withdrawals', 'reconciler'] as const) {
      await expect(
        as(role).query('UPDATE withdrawals SET requested_ledger = 0 WHERE id = $1', [before.id]),
        role,
      ).rejects.toThrow('permission denied');
    }
  });

  it('cannot say that something moved nothing that did', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await signedPayout(s);
    const payout = b.payoutEvent(w, w.nonce);
    const deposit = b.event({ amount: 600n, toMuxedId: victim.muxedId });
    happens(s, payout, deposit);
    for (const [event, nonces] of [
      [payout, [w.nonce]],
      [deposit, undefined],
    ] as const) {
      await expect(
        as('ingestor').tx((tx) =>
          insertEvent(tx, b, event, { status: 'ignored', ...(nonces && { nonces: [...nonces] }) }),
        ),
      ).rejects.toThrow('cannot be ignored');
    }
    // Nor that what moved nothing was somebody's, not even in the opening balance.
    const opening = inLedger(deposit, 900);
    await as('ingestor').tx((tx) => insertEvent(tx, b, opening, { status: 'ignored' }));
    await expect(
      as('ingestor').tx((tx) =>
        insertEvent(
          tx,
          b,
          { ...inLedger(deposit, 901), txHash: 'another' },
          { status: 'ignored', customer: victim.id },
        ),
      ),
    ).rejects.toThrow();
    // Nor the other way round.
    const nothing = b.event({ amount: 0n, toMuxedId: victim.muxedId });
    const minus = b.event({ amount: -5n, toMuxedId: victim.muxedId });
    for (const event of [nothing, minus]) {
      await expect(
        as('ingestor').tx((tx) =>
          insertEvent(tx, b, event, { status: 'credited', customer: victim.id }),
        ),
      ).rejects.toThrow('cannot be credited');
    }
  });

  it('cannot plant what stands in the way, where nobody can remove it', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    await follows(s, 20);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Not in ledgers that were compared with the chain.
    const old = b.ledger - 10;
    const planted = inLedger(b.event({ amount: 0n, toMuxedId: victim.muxedId }), old);
    b.ledger = s.honest.ledger;
    await expect(
      as('ingestor').tx((tx) => insertEvent(tx, b, planted, { status: 'ignored' })),
    ).rejects.toThrow('was compared with the chain');
    // In others, or where nothing is booked, it can be undone like everything else.
    const before = inLedger(planted, 900);
    const next = b.event({ amount: 5n, toMuxedId: victim.muxedId });
    happens(s, next);
    const sameId = { ...next, amount: 0n };
    const samePlace = { ...before, txHash: next.txHash };
    for (const inTheWay of [sameId, samePlace]) {
      await as('ingestor').tx((tx) => insertEvent(tx, b, inTheWay, { status: 'ignored' }));
      const refused = await s.ingest.pollOnce().then(
        () => '',
        (e: Error) => e.message,
      );
      // It says which one that is.
      expect(refused).toMatch(`event ${next.id} is not what it was when it was booked`);
      if (inTheWay.id !== next.id) expect(refused).toContain(`, as ${inTheWay.id}`);
      expect(await undo(s, inTheWay.id)).toEqual({
        fromCustomer: 0n,
        suspense: 0n,
        unfunded: [],
        reopened: null,
        madeIn: null,
      });
    }
    await s.ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_005n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Nobody was told of what moved nothing.
    expect((await b.outbox()).filter((o) => o.type === 'event.voided')).toEqual([]);
  });

  it('cannot take numbers ahead of those who come later', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const { rows } = await db.query<{ last: string }>('SELECT max(id) AS last FROM chain_events');
    const nothing = b.event({ amount: 0n });
    for (let n = 1; n <= 20; n++) {
      const planted = inLedger({ ...nothing, txHash: `planted ${n}` }, 900, n);
      const id = (BigInt(rows[0]!.last) + BigInt(n)).toString();
      await as('ingestor').tx((tx) => insertEvent(tx, b, planted, { status: 'ignored', id }));
    }
    happens(s, b.event({ amount: 5n, toMuxedId: victim.muxedId }));
    await s.ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_005n);
    // Nor anybody else, anywhere.
    const ahead = 10 ** 6;
    await as('ingestor').query(
      `INSERT INTO outbox (id, event_id, tenant_id, event_type, payload)
       VALUES ($2, 'evt_planted', $1, 'deposit.credited', '{}')`,
      [b.tenant.id, ahead],
    );
    await as('api').query(
      `INSERT INTO audit_log (id, tenant_id, actor, action) VALUES ($2, $1, 'x', 'customer.active')`,
      [b.tenant.id, ahead],
    );
    await as('reconciler').query(
      `INSERT INTO reconciliations (id, tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status)
       VALUES ($3, $1, $2, 1, 0, 1, 'mismatch')`,
      [b.tenant.id, b.asset.id, ahead],
    );
    for (const table of ['chain_events', 'outbox', 'audit_log', 'reconciliations']) {
      const { rows } = await db.query<{ last: string }>(`SELECT max(id) AS last FROM ${table}`);
      expect(Number(rows[0]!.last), table).toBeLessThan(ahead);
    }
  });

  it('cannot have a payout refunded that a forgotten signature can still make', async () => {
    const s = await scene(db);
    const { b, victim, honest, liar } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    // The database took over from another one at this ledger.
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger],
    );
    liar.transferError = 'HostError: Error(Contract, #13)';
    expect(await look(as('withdrawals'), s, w.id)).toBe(0);
    expect((await b.reload(w)).status).toBe('pending');
    for (const value of ['NULL', '5']) {
      await as('ingestor').query(
        `UPDATE ingest_cursor SET behind_ledger = ${value} WHERE tenant_id = $1`,
        [b.tenant.id],
      );
    }
    await look(as('withdrawals'), s, w.id);
    expect((await b.reload(w)).status).toBe('pending');
    await expect(
      as('ingestor').query(`UPDATE ingest_cursor SET stream = 'unlisted' WHERE tenant_id = $1`, [
        b.tenant.id,
      ]),
    ).rejects.toThrow('cannot be reassigned');
    // It is over when it is over.
    await follows(s, 120);
    await verdict(s);
    await look(as('withdrawals'), s, w.id);
    expect((await b.reload(w)).status).toBe('failed');
    expect(honest.spent.size).toBe(0);
  });

  it('cannot collect what nobody owes', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar } = s;
    const lie = b.event({ amount: 500n, toMuxedId: thief.muxedId });
    liar.events.push(lie);
    passes(s, b.ledger);
    await s.ingest.pollOnce();
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, {
        from: thief.id,
        to: victim.id,
        asset: b.asset.id,
        amount: 200n,
      }),
    );
    isHonestAgain(s);
    expect(await undo(s, lie.id)).toEqual({
      fromCustomer: 300n,
      suspense: -200n,
      unfunded: [],
      reopened: null,
      madeIn: null,
    });
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, lie.id],
    );
    const { suspense, of } = await accountsOf(s);
    const collect = (role: RoleName, from: string, amount: bigint, id = rows[0]!.id) =>
      as(role).tx((tx) => {
        const back = { reason: 'repayment', type: 'chain_event', id };
        return insertLegs(tx, b, [
          { ...back, account: from, amount: -amount },
          { ...back, account: suspense, amount },
        ]);
      });
    happens(s, b.event({ amount: 900n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    // They owe 200, and it is not for the ingestor to collect it.
    for (const role of ['ingestor', 'api'] as const) {
      await expect(collect(role, of(thief), 200n), role).rejects.toThrow('nothing happened that');
    }
    // Nor for anybody to collect more, or from somebody else, or the wrong way round.
    for (const [from, amount, id] of [
      [of(thief), 201n],
      [of(victim), 200n],
      [of(thief), -5n],
      [of(thief), 5n, '999999999'],
      [of(thief), 5n, `0${rows[0]!.id}`],
    ] as const) {
      await expect(collect('app', from, amount, id), `${from} ${amount}`).rejects.toThrow(
        'nothing happened that',
      );
    }
    await collect('app', of(thief), 150n);
    await expect(collect('app', of(thief), 51n)).rejects.toThrow('nothing happened that');
    await collect('app', of(thief), 50n);
    expect(await balanceOf(s, thief)).toBe(700n);
  });

  it('cannot collect from whoever a deposit was not for', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar } = s;
    const real = b.event({ amount: 500n, toMuxedId: victim.muxedId });
    happens(s, real);
    saysOf(liar, real, { toMuxedId: thief.muxedId });
    await s.ingest.pollOnce();
    const all = { from: thief.id, to: victim.id, asset: b.asset.id, amount: 500n };
    await db.tx((tx) => transfer(tx, b.tenant.id, all));
    expect(await undo(s, real.id)).toEqual({
      fromCustomer: 0n,
      suspense: -500n,
      unfunded: [],
      reopened: null,
      madeIn: null,
    });
    isHonestAgain(s);
    happens(s, b.event({ amount: 900n, toMuxedId: thief.muxedId }));
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, real.ledger - 1, s.honest.ledger));
    await s.ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(2_000n);
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2 AND status = 'void'`,
      [b.tenant.id, real.id],
    );
    const { suspense, of } = await accountsOf(s);
    const back = { reason: 'repayment', type: 'chain_event', id: rows[0]!.id };
    const legs = [
      { ...back, account: of(thief), amount: -500n },
      { ...back, account: suspense, amount: 500n },
    ];
    await expect(as('ingestor').tx((tx) => insertLegs(tx, b, legs))).rejects.toThrow(
      'nothing happened that',
    );
    await db.tx((tx) => insertLegs(tx, b, legs));
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });
});

describe('the API', () => {
  it('cannot credit a deposit a second time, at the expense of suspense', async () => {
    const s = await scene(db);
    const { b, thief } = s;
    happens(s, b.event({ amount: 100n }), b.event({ amount: 100n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const { suspense, of } = await accountsOf(s);
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND customer_id = $2',
      [b.tenant.id, thief.id],
    );
    const assignment = { reason: 'assignment', type: 'chain_event', id: rows[0]!.id };
    await expect(
      as('api').tx(async (tx) => {
        await tx.query('UPDATE chain_events SET resolved_at = now() WHERE id = $1', [rows[0]!.id]);
        await insertLegs(tx, b, [
          { ...assignment, account: suspense, amount: -100n },
          { ...assignment, account: of(thief), amount: 100n },
        ]);
      }),
    ).rejects.toThrow('stays so');
  });

  it('cannot say that a deposit was assigned, or that money was moved, without that', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    const stray = b.event({ amount: 100n });
    happens(s, stray);
    await s.ingest.pollOnce();
    await expect(
      as('api').query(
        `UPDATE chain_events SET status = 'credited', customer_id = $3, resolved_at = now()
          WHERE tenant_id = $1 AND event_id = $2`,
        [b.tenant.id, stray.id, thief.id],
      ),
    ).rejects.toThrow('the assignment of event');
    await expect(
      as('api').query(
        `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 5)`,
        [b.tenant.id, b.asset.id, victim.id, thief.id],
      ),
    ).rejects.toThrow('was not entered');
  });

  it('cannot say that somebody else has done something', async () => {
    const s = await scene(db);
    const { b } = s;
    for (const action of [
      'asset.added',
      'asset.opening_corrected',
      'ledger.adjusted',
      'event.voided',
      'withdrawal.declared_unpaid',
      'x',
    ]) {
      await expect(
        as('api').query(
          `INSERT INTO audit_log (tenant_id, actor, action, target, detail)
           VALUES ($1, 'x', $2, $3, '{"difference":"5"}')`,
          [b.tenant.id, action, b.asset.id],
        ),
        action,
      ).rejects.toThrow('is not done from here');
    }
  });

  it('cannot have a payout signed to somewhere else than it says', async () => {
    const s = await scene(db);
    const { b, thief, ingest } = s;
    happens(s, b.event({ amount: 600n, toMuxedId: thief.muxedId }));
    await ingest.pollOnce();
    await verdict(s);
    const { of } = await accountsOf(s);
    for (const [n, destination] of [accountAddress(), 'x', b.tenant.account].entries()) {
      const { rows } = await as('api').query<{ id: string }>(
        `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
           destination_base, amount, fee, idem_key, nonce, status)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 600, 0, $7, $8, 'pending')
         RETURNING id`,
        [
          ...[b.tenant.id, thief.id, b.asset.id, of(thief), destination, accountAddress()],
          ...[`x${n}`, n],
        ],
      );
      await verdict(s);
      expect(await look(as('withdrawals'), s, rows[0]!.id)).toBe(0);
      expect(await b.fail({ id: rows[0]!.id })).toBe('failed');
    }
  });

  it('cannot give away fees that were not kept', async () => {
    const s = await scene(db);
    const { b, thief } = s;
    const fees = await db.tx((tx) =>
      accountId(tx, { tenantId: b.tenant.id, assetId: b.asset.id, kind: 'fees' }),
    );
    happens(s, b.event({ amount: 1n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    const { of } = await accountsOf(s);
    const id = '01a22486-e85e-78ea-bf5f-3e22ded88d29';
    await expect(
      as('api').tx(async (tx) => {
        await tx.query(
          `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
           VALUES ($1, $2, $3, NULL, $4, 900)`,
          [id, b.tenant.id, b.asset.id, thief.id],
        );
        const moved = { reason: 'transfer', type: 'transfer', id, txn: id };
        await insertLegs(tx, b, [
          { ...moved, account: fees, amount: -900n },
          { ...moved, account: of(thief), amount: 900n },
        ]);
      }),
    ).rejects.toThrow('there are not that many fees');
  });

  it('cannot start payouts again while more is promised than there is', async () => {
    const s = await scene(db);
    const { b } = s;
    const theft = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 7n,
      spentNonces: [],
    });
    happens(s, theft);
    await s.ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const start = () =>
      as('api').query(
        `UPDATE tenants SET withdrawals_paused_at = NULL, withdrawals_paused_reason = NULL
          WHERE id = $1`,
        [b.tenant.id],
      );
    await expect(start()).rejects.toThrow('more is promised than there is');
    // What was sent to nobody does not make up for it.
    happens(s, b.event({ amount: 100n }));
    await s.ingest.pollOnce();
    await expect(start()).rejects.toThrow('more is promised than there is');
    await expect(b.resume()).rejects.toMatchObject({
      code: 'books_short',
      details: { short: [{ asset: 'USDC', asset_contract: b.asset.contract, amount: '7' }] },
    });
    // Somebody insists.
    expect(await b.resume({ despiteShortfall: true })).toBe(true);
    const { rows } = await db.query<{ detail: object }>(
      `SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'withdrawals.resumed'`,
      [b.tenant.id],
    );
    expect(rows).toEqual([{ detail: { despite_shortfall_of: ['USDC'] } }]);
    expect((await getCursor(db, b.tenant.id, 'main')).ledgerSeq).toBe(b.ledger);
  });
});
