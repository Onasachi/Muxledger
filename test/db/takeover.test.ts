/**
 * Whoever took over one service has its role in the database, and can write what they like as
 * far as that goes. The RPC that the reconciler asks is honest, and so are the other services.
 */
import {
  accountId,
  bookAsPayout,
  type Customer,
  checkInvariants,
  closeDeadAttempt,
  createCustomer,
  Database,
  derivedEventId,
  enqueue,
  failWithdrawal,
  getCursor,
  isBacked,
  leaseOutbox,
  listIgnored,
  listUnexpectedOutflows,
  listUnlisted,
  liveAttempt,
  migrate,
  type PoolEvent,
  pauseWithdrawals,
  ROLES,
  reinstateEvent,
  rewindCursor,
  roleSettings,
  setAssetEnabled,
  setCustomerStatus,
  spentElsewhere,
  transfer,
  unlistedSink,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import {
  encodeMuxedContract,
  endOfLedgerCursor,
  formatEventId,
  payoutNonce,
  startOfLedger,
} from '@muxledger/stellar';
import { Account, MuxedAccount } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { asRole, createDatabase, MIGRATIONS, type RoleName } from '../helpers/db.js';
import { ingestor, reconciler } from '../helpers/fake-rpc.js';
import { accountAddress, contractId } from '../helpers/fixtures.js';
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
let url: string;

beforeAll(async () => {
  ({ db, owner, as, drop, url } = await createDatabase(inject('databaseUrl')));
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
    for (const ledger of [payout.ledger - 1, never, null]) {
      await expect(
        as('ingestor').tx(async (tx) => {
          await insertEvent(tx, b, payout, {
            status: 'settled',
            customer: victim.id,
            withdrawal: w.id,
            nonces: [w.nonce],
          });
          await confirm(tx, w, payout);
          const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger };
          await insertLegs(tx, b, [
            { ...paid, account: of(victim), amount: -600n },
            { ...paid, account: world, amount: 600n },
          ]);
        }),
        String(ledger),
      ).rejects.toThrow('nothing happened that this');
    }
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
    const payout = b.payoutEvent(live, live.nonce);
    happens(s, payout);
    // Not even when it is over: it may turn out not to have been made.
    await expect(
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, payout, {
          status: 'settled',
          customer: victim.id,
          withdrawal: live.id,
          nonces: [live.nonce],
        });
        await tx.query(
          `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3,
                                  lease_until = 'infinity' WHERE id = $1`,
          [live.id, payout.txHash, payout.ledger],
        );
      }),
    ).rejects.toThrow('from here');
    await ingest.pollOnce();
    // Signatures that nobody has made.
    const settled = payout.ledger;
    for (const [signed, until, func] of [
      [1, '2000000000', ''],
      [settled, '2000000000', ''],
      [1, String(settled), ''],
      [settled, String(settled), 'f'],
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
    await expect(
      as('ingestor').query(
        `UPDATE withdrawal_attempts SET closed_at = 'infinity' WHERE withdrawal_id = $1`,
        [live.id],
      ),
    ).rejects.toThrow('cannot be that from here');
    // Nor a second one that landed, which would be as it should be.
    await expect(
      as('ingestor').query(
        `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
           expiration_ledger, func_xdr, auth_xdr, state, tx_hash, closed_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $4, '', '', 'landed', $5, now())`,
        [b.tenant.id, live.id, live.nonce.toString(), settled, payout.txHash],
      ),
    ).rejects.toThrow('withdrawal_attempts_landed');
    // And those that could be said before that was so do not count.
    const old = (set: string) =>
      owner.tx(async (tx) => {
        await tx.query('ALTER TABLE withdrawal_attempts DISABLE TRIGGER USER');
        await tx.query(`UPDATE withdrawal_attempts SET ${set} WHERE withdrawal_id = $1`, [live.id]);
        await tx.query('ALTER TABLE withdrawal_attempts ENABLE TRIGGER USER');
      });
    const { rows: now } = await db.query<{ signed_ledger: string; expiration_ledger: string }>(
      'SELECT signed_ledger, expiration_ledger FROM withdrawal_attempts WHERE withdrawal_id = $1',
      [live.id],
    );
    const was = `signed_ledger = ${now[0]!.signed_ledger},
                 expiration_ledger = ${now[0]!.expiration_ledger}`;
    const never = 'signed_ledger = 1, expiration_ledger = 2000000000';
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger - 200],
    );
    await old(never);
    expect(await b.fail(open)).toMatchObject({ until: expect.any(Number) });
    await old(`func_xdr = '', ${never}`);
    expect(await b.fail(open)).toBe('failed');
    await old(`func_xdr = 'f', ${was}`);
  });

  it('cannot open a payout again, also if it was undone when that did not open it', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    happens(s, b.payoutEvent(await b.reload(w), w.nonce));
    await s.ingest.pollOnce();
    const triggers = (what: string, tables: string[]) =>
      tables.map((table) => `ALTER TABLE ${table} ${what} TRIGGER USER`).join(';');
    const open = (role: RoleName) =>
      as(role).query(
        `UPDATE withdrawals SET status = 'pending', tx_hash = NULL, settled_ledger = NULL
          WHERE id = $1`,
        [w.id],
      );
    await owner.query(triggers('DISABLE', ['chain_events']));
    await owner.query(`UPDATE chain_events SET status = 'void' WHERE withdrawal_id = $1`, [w.id]);
    await owner.query(triggers('ENABLE', ['chain_events']));
    for (const role of ['api', 'ingestor', 'withdrawals', 'reconciler', 'webhooks'] as const) {
      await expect(open(role), role).rejects.toThrow(/already confirmed|from here|denied/);
      await expect(
        as(role).query(`UPDATE withdrawal_attempts SET state = 'live' WHERE withdrawal_id = $1`, [
          w.id,
        ]),
        role,
      ).rejects.toThrow(/already landed|from here|denied/);
    }
    await owner.query(triggers('DISABLE', ['chain_events']));
    await owner.query(`UPDATE chain_events SET status = 'settled' WHERE withdrawal_id = $1`, [
      w.id,
    ]);
    await owner.query(triggers('ENABLE', ['chain_events']));
  });

  it('cannot settle a payout and leave its signature out', async () => {
    const s = await scene(db);
    const { b, thief } = s;
    const w = await signedPayout(s);
    const lie = b.payoutEvent(w, w.nonce);
    const { world, of } = await accountsOf(s);
    await expect(
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, lie, {
          status: 'settled',
          customer: thief.id,
          withdrawal: w.id,
          nonces: [w.nonce],
        });
        await tx.query(
          `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3
            WHERE id = $1`,
          [w.id, lie.txHash, lie.ledger],
        );
        const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: lie.ledger };
        await insertLegs(tx, b, [
          { ...paid, account: of(thief), amount: -600n },
          { ...paid, account: world, amount: 600n },
        ]);
      }),
    ).rejects.toThrow('has a signature out');
    // Nor with another one that is said to have landed.
    await expect(
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, lie, {
          status: 'settled',
          customer: thief.id,
          withdrawal: w.id,
          nonces: [w.nonce],
        });
        await tx.query(
          `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3
            WHERE id = $1`,
          [w.id, lie.txHash, lie.ledger],
        );
        await tx.query(
          `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
             expiration_ledger, func_xdr, auth_xdr, state, tx_hash, closed_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $4, '', '', 'landed', $5, now())`,
          [b.tenant.id, w.id, w.nonce.toString(), lie.ledger, lie.txHash],
        );
        const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: lie.ledger };
        await insertLegs(tx, b, [
          { ...paid, account: of(thief), amount: -600n },
          { ...paid, account: world, amount: 600n },
        ]);
      }),
    ).rejects.toThrow('has a signature out');
  });

  it('cannot settle a payout that was never signed, without saying so', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    const lie = b.payoutEvent(w, w.nonce);
    const { world, of } = await accountsOf(s);
    await expect(
      as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, lie, {
          status: 'settled',
          customer: victim.id,
          withdrawal: w.id,
          nonces: [w.nonce],
        });
        await confirm(tx, w, lie);
        const paid = { reason: 'withdrawal', type: 'withdrawal', id: w.id, ledger: lie.ledger };
        await insertLegs(tx, b, [
          { ...paid, account: of(victim), amount: -600n },
          { ...paid, account: world, amount: 600n },
        ]);
      }),
    ).rejects.toThrow('has a signature out');
  });

  it.each([
    ['somebody else’s account', 'thief', 600n, 5n, 'payout'],
    ['another fee', 'victim', 600n, 4n, 'payout'],
    ['a fee that fees do not get', 'victim', 600n, 5n, 'payout', 4n],
    ['another amount', 'victim', 599n, 5n, 'payout'],
    ['another transaction', 'victim', 600n, 5n, 'another'],
  ] as const)(
    'cannot settle a payout with %s',
    async (_, payer, amount, fee, hash, kept: bigint = fee) => {
      const s = await scene(db);
      const { b, victim } = s;
      happens(s, b.event({ amount: 1_000n, toMuxedId: s.thief.muxedId }));
      await s.ingest.pollOnce();
      const w = await b.withdraw(victim, 600n, { fee: 5n });
      await b.attempt(w);
      await db.tx((tx) =>
        accountId(tx, { tenantId: b.tenant.id, assetId: b.asset.id, kind: 'fees' }),
      );
      const paid = b.payoutEvent(w, w.nonce);
      const { world, fees, of } = await accountsOf(s);
      const settle = (who: Customer, what: bigint, cost: bigint, keeps: bigint, txHash: string) =>
        as('ingestor').tx(async (tx) => {
          await insertEvent(tx, b, paid, {
            status: 'settled',
            customer: victim.id,
            withdrawal: w.id,
            nonces: [w.nonce],
          });
          await tx.query(
            `UPDATE withdrawals SET status = 'confirmed', tx_hash = $2, settled_ledger = $3
              WHERE id = $1`,
            [w.id, paid.txHash, paid.ledger],
          );
          await tx.query(
            `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = $2, closed_at = now()
              WHERE withdrawal_id = $1 AND state = 'live'`,
            [w.id, txHash],
          );
          const ref = { type: 'withdrawal', id: w.id };
          await insertLegs(tx, b, [
            { ...ref, reason: 'withdrawal', ledger: paid.ledger, account: of(who), amount: -what },
            { ...ref, reason: 'withdrawal', ledger: paid.ledger, account: world, amount: what },
          ]);
          await insertLegs(tx, b, [
            { ...ref, reason: 'fee', account: of(who), amount: -cost },
            { ...ref, reason: 'fee', account: fees!, amount: keeps },
          ]);
        });
      const other = payer === 'thief' ? s.thief : victim;
      await expect(
        settle(other, amount, fee, kept, hash === 'another' ? '0'.repeat(64) : paid.txHash),
      ).rejects.toThrow(/nothing happened that|cannot be that from here|unbalanced/);
      expect((await b.reload(w)).status).toBe('submitted');
      // As it was, it can be.
      await settle(victim, 600n, 5n, 5n, paid.txHash);
      expect(await balanceOf(s, victim)).toBe(395n);
    },
  );

  it.each([
    ['covered_before', 'was settled before', 'chain events cannot change'],
    ['paid_before', 'was paid before', 'was paid before'],
  ])('cannot say that a loss was settled before (%s)', async (column, refused, fixed) => {
    const s = await scene(db);
    const { b } = s;
    const theft = b.event({
      from: b.tenant.account,
      to: accountAddress(),
      amount: 5n,
      spentNonces: [],
    });
    const book = (role: RoleName) =>
      as(role).tx((tx) =>
        insertEvent(tx, b, theft, {
          status: 'unexpected',
          nonces: [],
          more: { [column]: '5' },
        }),
      );
    await expect(book('ingestor')).rejects.toThrow('permission denied');
    await expect(book('app')).rejects.toThrow(refused);
    happens(s, theft);
    await s.ingest.pollOnce();
    for (const value of ['5', 'NaN']) {
      await expect(
        db.query(`UPDATE chain_events SET ${column} = $2 WHERE event_id = $1`, [theft.id, value]),
      ).rejects.toThrow(fixed);
    }
  });

  it('cannot have a deposit be nobody’s that is somebody’s', async () => {
    const s = await scene(db);
    const { b, victim, ingest } = s;
    const { world, suspense } = await accountsOf(s);
    const book = (event: PoolEvent) =>
      as('ingestor').tx(async (tx) => {
        const id = await insertEvent(tx, b, event, { status: 'suspense' });
        const got = { reason: 'deposit', type: 'chain_event', id, ledger: event.ledger };
        await insertLegs(tx, b, [
          { ...got, account: world, amount: -event.amount },
          { ...got, account: suspense, amount: event.amount },
        ]);
      });
    const real = b.event({ amount: 500n, toMuxedId: victim.muxedId });
    await expect(book(real)).rejects.toThrow('cannot be suspense');
    happens(s, real);
    await ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_500n);
    // If they cannot have it, it is.
    const disable = (status: 'active' | 'disabled') =>
      as('api').tx((tx) => setCustomerStatus(tx, b.tenant.id, victim.id, status, 'api_key:1'));
    await disable('disabled');
    const later = b.event({ amount: 7n, toMuxedId: victim.muxedId });
    happens(s, later);
    await book(later);
    await disable('active');
    await db.tx((tx) => setAssetEnabled(tx, b.tenant.id, b.asset.id, false));
    const last = b.event({ amount: 8n, toMuxedId: victim.muxedId });
    happens(s, last);
    await book(last);
    await db.tx((tx) => setAssetEnabled(tx, b.tenant.id, b.asset.id, true));
    await ingest.pollOnce();
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('cannot book a payout again as money that just left', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const event = b.payoutEvent(w, w.nonce);
    happens(s, event);
    await s.ingest.pollOnce();
    expect((await b.reload(w)).status).toBe('confirmed');
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2',
      [b.tenant.id, event.id],
    );
    const { world, suspense } = await accountsOf(s);
    const left = { reason: 'outflow', type: 'chain_event', id: rows[0]!.id, ledger: event.ledger };
    await expect(
      as('ingestor').tx((tx) =>
        insertLegs(tx, b, [
          { ...left, account: world, amount: 600n },
          { ...left, account: suspense, amount: -600n },
        ]),
      ),
    ).rejects.toThrow('nothing happened that');
  });

  it('cannot say what is no value', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const event = b.event({ amount: 5n, toMuxedId: null });
    const opening = inLedger(event, 900);
    const out = b.event({ from: b.tenant.account, to: accountAddress(), amount: 5n });
    const tries: [string, PoolEvent, Record<string, unknown>][] = [
      ['an amount', event, { amount: 'NaN' }],
      ['an amount before the opening', opening, { amount: 'NaN', status: 'ignored' }],
      ['an ID', event, { to_muxed_id: 'NaN' }],
      ['an ID below zero', event, { to_muxed_id: '-1' }],
      ['an ID that is too large', event, { to_muxed_id: '18446744073709551616' }],
      ['a time', event, { closed_at: 'infinity' }],
      ['a time in the past', event, { closed_at: '-infinity' }],
      ['a time that no clock shows', event, { closed_at: '200000-01-01' }],
      ['a nonce', out, { status: 'unexpected', spent_nonces: '{NULL}' }],
      ['one nonce of two', out, { status: 'unexpected', spent_nonces: '{5,NULL}' }],
      ['a table of nonces', out, { status: 'unexpected', spent_nonces: '{{5,6},{7,8}}' }],
      ['nonces that start somewhere', out, { status: 'unexpected', spent_nonces: '[0:1]={5,6}' }],
    ];
    for (const [what, e, more] of tries) {
      await expect(
        as('ingestor').tx((tx) => insertEvent(tx, b, e, { status: 'suspense', more })),
        what,
      ).rejects.toThrow(/violates check constraint|multidimensional/);
    }
    for (const set of [
      `slack = 'NaN'`,
      `slack = 'Infinity'`,
      'slack = 1000',
      `latest_ledger = 5000000000`,
    ]) {
      await expect(
        as('ingestor').query(`UPDATE ingest_cursor SET ${set} WHERE tenant_id = $1`, [b.tenant.id]),
        set,
      ).rejects.toThrow('violates check constraint');
    }
    // A clock that is ahead would have no ledger close before it.
    await as('ingestor').query(
      `UPDATE ingest_cursor SET advanced_at = '9000-01-01' WHERE tenant_id = $1`,
      [b.tenant.id],
    );
    const { rows: clock } = await db.query<{ ahead: boolean }>(
      `SELECT advanced_at > now() AS ahead FROM ingest_cursor
        WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id],
    );
    expect(clock).toEqual([{ ahead: false }]);
    await follows(s, 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    void victim;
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
      [formatEventId({ ledger: at, tx: 1, op: 0, event: 0 }), at],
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
    // What is not listed is not read further than what is.
    const unlisted = (ledger: number) =>
      as('ingestor').query(
        `UPDATE ingest_cursor SET cursor = $2, ledger_seq = $3
          WHERE tenant_id = $1 AND stream = 'unlisted'`,
        [b.tenant.id, cursor(ledger), ledger],
      );
    await db.query(`UPDATE ingest_cursor SET advanced_at = now() WHERE tenant_id = $1`, [
      b.tenant.id,
    ]);
    await unlisted(at + 50);
    for (const ledger of [at + 200, 2_000_000_000]) {
      await expect(unlisted(ledger), String(ledger)).rejects.toThrow('reading cannot go to');
    }
    await follows(s, 1);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect((await getCursor(db, b.tenant.id, 'main')).ledgerSeq).toBe(b.ledger);
    // And it comes back with the rest.
    await db.tx((tx) => rewindCursor(tx, b.tenant.id, b.ledger - 1, b.ledger));
    expect((await getCursor(db, b.tenant.id, 'unlisted')).ledgerSeq).toBe(b.ledger);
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
      `UPDATE ingest_cursor SET ledger_seq = $2, cursor = $3, latest_ledger = $2, slack = 100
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

  it('cannot book so much that nobody can compare it', async () => {
    const s = await scene(db);
    const { b, victim, honest, ingest } = s;
    const nothing = b.event({ amount: 0n });
    await as('ingestor').tx(async (tx) => {
      for (let n = 1; n <= 1_050; n++) {
        const planted = inLedger({ ...nothing, txHash: `planted ${n}` }, nothing.ledger, n);
        await insertEvent(tx, b, planted, { status: 'ignored' });
      }
    });
    // What happened comes after all that, and is booked as it was.
    happens(s, b.event({ amount: 5n, toMuxedId: victim.muxedId }));
    await ingest.pollOnce();
    const found = (await verdict(s))!;
    expect(found).toMatchObject({ status: 'mismatch', difference: 0n });
    const { events, events_that_differ: many } = (found as { detail: Record<string, unknown> })
      .detail as { events: { what: string }[]; events_that_differ: number };
    expect(new Set(events.map((e) => e.what))).toEqual(new Set(['not_on_chain']));
    expect(many).toBe(1_002);
    expect(honest.events).toHaveLength(2);
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE chain_events DISABLE TRIGGER USER');
      await tx.query(`DELETE FROM chain_events WHERE tx_hash LIKE 'planted %'`);
      await tx.query('ALTER TABLE chain_events ENABLE TRIGGER USER');
    });
  });

  it('cannot take numbers ahead of those who come later', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const { rows } = await db.query<{ last: string }>('SELECT max(id) AS last FROM chain_events');
    const nothing = b.event({ amount: 0n });
    for (let n = 1; n <= 20; n++) {
      const planted = inLedger({ ...nothing, txHash: `planted ${n}` }, 900, n);
      const id = (BigInt(rows[0]!.last) + BigInt(n)).toString();
      const plant = (role: RoleName) =>
        as(role).tx((tx) => insertEvent(tx, b, planted, { status: 'ignored', more: { id } }));
      await expect(plant('ingestor')).rejects.toThrow('permission denied');
      // Where everything runs as one, it can be said, and is passed over.
      await plant('app');
    }
    happens(s, b.event({ amount: 5n, toMuxedId: victim.muxedId }));
    await s.ingest.pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_005n);
    // Nor anybody else, anywhere.
    const ahead = 10 ** 6;
    for (const role of ['ingestor', 'app'] as const) {
      const planting = as(role).query(
        `INSERT INTO outbox (id, event_id, tenant_id, event_type, payload)
         VALUES ($2, 'evt_planted', $1, 'deposit.credited', '{}')`,
        [b.tenant.id, ahead],
      );
      await (role === 'app' ? planting : expect(planting).rejects.toThrow('permission denied'));
    }
    for (const role of ['api', 'app'] as const) {
      const planting = as(role).query(
        `INSERT INTO audit_log (id, tenant_id, actor, action)
         VALUES ($2, $1, 'x', 'customer.active')`,
        [b.tenant.id, ahead],
      );
      await (role === 'app' ? planting : expect(planting).rejects.toThrow('permission denied'));
    }
    for (const role of ['reconciler', 'app'] as const) {
      const planting = as(role).query(
        `INSERT INTO reconciliations (id, tenant_id, asset_id, ledger_seq, on_chain, ledger_total,
                                      status)
         VALUES ($3, $1, $2, 1, 0, 1, 'mismatch')`,
        [b.tenant.id, b.asset.id, ahead],
      );
      await (role === 'app' ? planting : expect(planting).rejects.toThrow('permission denied'));
    }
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
    ).rejects.toThrow('permission denied');
    await expect(
      db.query(`UPDATE ingest_cursor SET stream = 'unlisted' WHERE tenant_id = $1`, [b.tenant.id]),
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
    // They owe 200, and it is not for services to collect it, from whoever.
    for (const role of ['ingestor', 'api'] as const) {
      for (const from of [of(thief), of(victim)]) {
        await expect(collect(role, from, 200n), role).rejects.toThrow('nothing happened that');
      }
    }
    // Nor for anybody to collect more, or the wrong way round, or what it is not about.
    for (const [from, amount, id] of [
      [of(thief), 201n],
      [of(victim), 201n],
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

  it.each(['api', 'ingestor'] as const)(
    'cannot collect more than was spent, in parts of one transaction (%s)',
    async (role) => {
      const s = await scene(db);
      const { b, victim, thief, liar } = s;
      // An RPC said that a deposit of 60 was one of 100, and the customer passed that on. It was
      // corrected, so they owe 40.
      const real = b.event({ amount: 60n, toMuxedId: victim.muxedId });
      happens(s, real);
      saysOf(liar, real, { amount: 100n });
      await s.ingest.pollOnce();
      await db.tx((tx) =>
        transfer(tx, b.tenant.id, {
          from: victim.id,
          to: thief.id,
          asset: b.asset.id,
          amount: 1_100n,
        }),
      );
      await undo(s, real.id);
      isHonestAgain(s);
      await db.tx((tx) => rewindCursor(tx, b.tenant.id, real.ledger - 1, s.honest.ledger));
      await s.ingest.pollOnce();
      happens(s, b.event({ amount: 1_000n, toMuxedId: victim.muxedId }));
      await s.ingest.pollOnce();
      expect(await verdict(s)).toMatchObject({ status: 'ok' });
      expect(await balanceOf(s, victim)).toBe(1_000n);
      const { suspense, of } = await accountsOf(s);
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2 AND status = 'void'`,
        [b.tenant.id, real.id],
      );
      const back = { reason: 'repayment', type: 'chain_event', id: rows[0]!.id };
      const collect = (...legs: [string, bigint][]) =>
        as(role).tx((tx) =>
          insertLegs(
            tx,
            b,
            legs.map(([account, amount]) => ({ ...back, account, amount })),
          ),
        );
      const parts = (n: number, amount: bigint) =>
        Array.from({ length: n }, () => [suspense, amount] as [string, bigint]);
      for (const legs of [
        [...parts(25, 40n), [of(victim), -1_000n]],
        [...parts(2, 40n), [of(victim), -80n]],
        [[of(victim), -40n], [of(victim), -40n], ...parts(1, 40n)],
        [[of(victim), -80n], ...parts(2, 40n)],
        [...parts(2, 20n), [of(victim), -40n]],
      ] as [string, bigint][][]) {
        await expect(collect(...legs)).rejects.toThrow('nothing happened that');
      }
      expect(await balanceOf(s, victim)).toBe(1_000n);
      await collect([suspense, 40n], [of(victim), -40n]);
      await expect(collect([suspense, 1n], [of(victim), -1n])).rejects.toThrow(
        'nothing happened that',
      );
      expect(await balanceOf(s, victim)).toBe(960n);
      expect(await checkInvariants(db)).toEqual([]);
    },
  );

  it('cannot collect from somebody else what a customer had spent', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    const real = b.event({ amount: 100n, toMuxedId: thief.muxedId });
    happens(s, real, b.event({ amount: 700n, toMuxedId: thief.muxedId }));
    await s.ingest.pollOnce();
    await db.tx((tx) =>
      transfer(tx, b.tenant.id, {
        from: thief.id,
        to: victim.id,
        asset: b.asset.id,
        amount: 800n,
      }),
    );
    await undo(s, real.id);
    await db.tx((tx) =>
      reinstateEvent(tx, b.tenant.id, {
        eventId: real.id,
        direction: 'in',
        reason: 'x',
        actor: 'cli:ops',
      }),
    );
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM chain_events WHERE tenant_id = $1 AND event_id = $2 AND status = 'void'`,
      [b.tenant.id, real.id],
    );
    const { world, suspense, of } = await accountsOf(s);
    const again = (payer: Customer) =>
      as('ingestor').tx(async (tx) => {
        const id = await insertEvent(tx, b, real, { status: 'credited', customer: thief.id });
        const got = { reason: 'deposit', type: 'chain_event', id, ledger: real.ledger };
        await insertLegs(tx, b, [
          { ...got, account: world, amount: -100n },
          { ...got, account: of(thief), amount: 100n },
        ]);
        const back = { reason: 'repayment', type: 'chain_event', id: rows[0]!.id };
        await insertLegs(tx, b, [
          { ...back, account: of(payer), amount: -100n },
          { ...back, account: suspense, amount: 100n },
        ]);
      });
    await expect(again(victim)).rejects.toThrow('nothing happened that');
    await again(thief);
    expect(await balanceOf(s, victim)).toBe(1_800n);
    expect(await balanceOf(s, thief)).toBe(0n);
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
           destination_base, amount, fee, idem_key, status)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 600, 0, $7, 'pending')
         RETURNING id`,
        [...[b.tenant.id, thief.id, b.asset.id, of(thief), destination, accountAddress()], `x${n}`],
      );
      await verdict(s);
      expect(await look(as('withdrawals'), s, rows[0]!.id)).toBe(0);
      expect(await b.fail({ id: rows[0]!.id })).toBe('failed');
    }
  });

  it('cannot ask for a payout of what is no amount', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    const { of } = await accountsOf(s);
    const ask = (amount: string, fee: string, unfunded = '0') =>
      as('api').query(
        `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
           destination_base, amount, fee, idem_key, status${unfunded === '0' ? '' : ', unfunded'})
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $5, $6, $7, 'x', 'pending'
                 ${unfunded === '0' ? '' : `, '${unfunded}'`})`,
        [b.tenant.id, victim.id, b.asset.id, of(victim), accountAddress(), amount, fee],
      );
    await expect(ask('NaN', '0')).rejects.toThrow('withdrawals_sane');
    await expect(ask('1', 'NaN')).rejects.toThrow('withdrawals_sane');
    await expect(ask('1', '0', 'NaN')).rejects.toThrow('permission denied');
    await expect(
      as('api').query(
        `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'NaN')`,
        [b.tenant.id, b.asset.id, victim.id, thief.id],
      ),
    ).rejects.toThrow('transfers_sane');
    await expect(
      as('api').query(
        `UPDATE tenants SET withdrawals_paused_at = 'infinity', withdrawals_paused_reason = 'x'
          WHERE id = $1`,
        [b.tenant.id],
      ),
    ).rejects.toThrow('tenants_sane');
    expect(await availableOf(s, victim)).toBe(1_000n);
  });

  it('cannot ask for a payout that was made before anybody asked', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const cold = accountAddress();
    const { of } = await accountsOf(s);
    const ask = (destination: string, more = {}) =>
      as('api').query(
        `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
           destination_base, amount, fee, idem_key, status${Object.keys(more).map((k) => `, ${k}`)})
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 300, 0, 'k', 'pending'
                 ${Object.values(more).map((v) => `, ${v}`)})`,
        [b.tenant.id, victim.id, b.asset.id, of(victim), destination, cold],
      );
    // The nonce is not for it to choose. (One that an admin operation has spent would make a payout
    // that can neither be made nor given up.)
    await expect(ask(cold, { nonce: 4711 })).rejects.toThrow('permission denied');
    await expect(as('api').query('SELECT nonce_key FROM tenants')).rejects.toThrow(
      'permission denied',
    );
    // And if what it will be was spent on something, for whatever reason:
    const { rows } = await db.query<{ nonce: string }>(`SELECT free_nonce($1, 'k') AS nonce`, [
      b.tenant.id,
    ]);
    const sweep = b.event({
      from: b.tenant.account,
      to: cold,
      amount: 300n,
      spentNonces: [BigInt(rows[0]!.nonce)],
    });
    happens(s, sweep);
    await s.ingest.pollOnce();
    for (const destination of ['x', cold]) {
      await expect(ask(destination)).rejects.toThrow('was spent before');
    }
  });

  it('cannot ask for a payout, or anything else, with a text that nobody can read', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const { of } = await accountsOf(s);
    const long = `repeat('x', 300000)`;
    const tries: [RoleName, string, string][] = [
      [
        'api',
        'too long for withdrawals',
        `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
           destination_base, amount, fee, idem_key, status)
         VALUES (gen_random_uuid(), '${b.tenant.id}', '${victim.id}', '${b.asset.id}',
                 '${of(victim)}', ${long}, 'x', 1, 0, 'k', 'pending')`,
      ],
      [
        'api',
        'too long for tenants',
        `UPDATE tenants SET withdrawals_paused_at = now(), withdrawals_paused_reason = ${long}
          WHERE id = '${b.tenant.id}'`,
      ],
      [
        'api',
        'too long for idempotency_keys',
        `INSERT INTO idempotency_keys (tenant_id, key, route, request_hash, response_status,
                                       response_body)
         VALUES ('${b.tenant.id}', 'k', 'r', '', 200, jsonb_build_object('x', ${long}))`,
      ],
      [
        'api',
        'too long for audit_log',
        `INSERT INTO audit_log (tenant_id, actor, action, detail)
         VALUES ('${b.tenant.id}', 'api_key:1', 'customer.active', jsonb_build_object('x', ${long}))`,
      ],
      [
        'withdrawals',
        'too long for outbox',
        `INSERT INTO outbox (tenant_id, event_type, payload)
         VALUES ('${b.tenant.id}', 'withdrawal.failed', jsonb_build_object('x', ${long}))`,
      ],
      [
        'reconciler',
        'too long for reconciliations',
        `INSERT INTO reconciliations (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status,
                                      detail)
         VALUES ('${b.tenant.id}', '${b.asset.id}', 1, 0, 0, 'mismatch',
                 jsonb_build_object('x', ${long}))`,
      ],
      [
        'ingestor',
        'too long for ingest_cursor',
        `UPDATE ingest_cursor SET error = ${long} WHERE tenant_id = '${b.tenant.id}'`,
      ],
    ];
    for (const [role, constraint, sql] of tries) {
      await expect(as(role).query(sql), constraint).rejects.toThrow(constraint);
    }
    const event = b.event({ amount: 5n });
    for (const [more, constraint] of [
      [{ from: 'x'.repeat(300) }, 'too long for chain_events'],
      [{ txHash: 'x'.repeat(300) }, 'too long for chain_events'],
      [{ to: 'x'.repeat(300) }, 'too long for chain_events'],
    ] as const) {
      await expect(
        as('ingestor').tx((tx) =>
          insertEvent(tx, b, { ...event, ...more }, { status: 'suspense' }),
        ),
      ).rejects.toThrow(constraint);
    }
    const many = { from: b.tenant.account, to: 'G' };
    for (const [n, refused] of [
      [4_097, true],
      [4_096, false],
    ] as const) {
      const nonces = Array.from({ length: n }, (_, at) => BigInt(at));
      const insert = as('ingestor').tx(async (tx) => {
        await insertEvent(tx, b, b.event({ amount: 5n, ...many }), {
          status: 'unexpected',
          nonces,
        });
        throw new Error('not too long');
      });
      await expect(insert).rejects.toThrow(refused ? 'too long for chain_events' : 'not too long');
    }
    // Reasons are cut.
    for (const role of ['ingestor', 'withdrawals', 'reconciler'] as const) {
      await as(role).query(`SELECT pause_withdrawals($1, ${long}, 'x')`, [b.tenant.id]);
    }
    expect((await b.tenantNow()).withdrawalsPausedReason).toHaveLength(1_000);
    // Every table that has texts has such a limit, for what is new and for what changes.
    const { rows } = await owner.query<{ name: string; limited: number }>(
      `SELECT c.relname AS name,
              (SELECT count(*)::int FROM pg_trigger t
                WHERE t.tgrelid = c.oid AND t.tgname IN ('short','short_still')) AS limited
         FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND c.relname <> 'schema_migrations'
          AND EXISTS (SELECT 1 FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND NOT a.attisdropped
                         AND a.atttypid IN ('text'::regtype, 'jsonb'::regtype, 'bytea'::regtype))`,
    );
    expect(rows.length).toBeGreaterThan(15);
    expect(rows.filter((r) => r.limited !== 2)).toEqual([]);
  });

  it('has the numbers and the addresses that the code has', async () => {
    const s = await scene(db);
    const { b } = s;
    const { rows: keys } = await db.query<{ nonce_key: Buffer }>(
      'SELECT nonce_key FROM tenants WHERE id = $1',
      [b.tenant.id],
    );
    const key = keys[0]!.nonce_key;
    for (const payout of ['k', '', 'ä😀', 'x'.repeat(255), `${Math.random()}`]) {
      for (const salt of [0, 1, 4711]) {
        const { rows } = await owner.query<{ nonce: string }>(
          'SELECT payout_nonce($1, $2, $3, $4) AS nonce',
          [key, b.tenant.account, payout, salt],
        );
        expect(BigInt(rows[0]!.nonce)).toBe(payoutNonce(key, b.tenant.account, payout, salt));
      }
    }
    // One that is taken is not given again, and nobody chooses one, whoever it is.
    const w = await b.withdraw(s.victim, 5n, { key: 'taken' });
    expect(w.nonce).toBe(payoutNonce(key, b.tenant.account, 'taken'));
    const { rows: next } = await db.query<{ nonce: string }>(
      `SELECT free_nonce($1, 'taken') AS nonce`,
      [b.tenant.id],
    );
    expect(BigInt(next[0]!.nonce)).toBe(payoutNonce(key, b.tenant.account, 'taken', 1));
    const { of: account } = await accountsOf(s);
    const { rows: chosen } = await db.query<{ nonce: string }>(
      `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
         destination_base, amount, fee, idem_key, nonce, status)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'x', 'x', 1, 0, 'chosen', 4711, 'pending')
       RETURNING nonce`,
      [b.tenant.id, s.victim.id, b.asset.id, account(s.victim)],
    );
    expect(BigInt(chosen[0]!.nonce)).toBe(payoutNonce(key, b.tenant.account, 'chosen'));
    const long = Buffer.alloc(100, 7);
    const { rows: of } = await owner.query<{ nonce: string }>(
      `SELECT payout_nonce($1, 'C', 'x', 0) AS nonce`,
      [long],
    );
    expect(BigInt(of[0]!.nonce)).toBe(payoutNonce(long, 'C', 'x', 0));
    const ids = [0n, 1n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n];
    for (let i = 0; i < 20; i++) ids.push(BigInt(Math.floor(Math.random() * 2 ** 52)) * 4_093n);
    for (const id of ids) {
      const account = contractId();
      const address = encodeMuxedContract(account, id);
      const muxed = new MuxedAccount(new Account(accountAddress(), '0'), id.toString()).accountId();
      const { rows } = await owner.query<{ address: string; w: string; m: string }>(
        'SELECT deposit_address($1, $2) AS address, muxed_id_of($3) AS w, muxed_id_of($4) AS m',
        [account, id.toString(), address, muxed],
      );
      expect(rows).toEqual([{ address, w: id.toString(), m: id.toString() }]);
    }
    const { rows } = await owner.query(
      `SELECT muxed_id_of($1) AS g, muxed_id_of($2) AS c, muxed_id_of('W') AS w`,
      [accountAddress(), contractId()],
    );
    expect(rows).toEqual([{ g: null, c: null, w: null }]);
  });

  it('cannot have a customer of tomorrow be paid somewhere else', async () => {
    const s = await scene(db);
    const { b } = s;
    const insert = (columns: string, values: unknown[]) =>
      as('api').query(
        `INSERT INTO customers (id, tenant_id, external_ref${columns})
         VALUES (gen_random_uuid(), $1, 'user_8842'${values.map((_, i) => `, $${i + 2}`).join('')})`,
        [b.tenant.id, ...values],
      );
    const elsewhere = encodeMuxedContract(contractId(), 7n);
    await expect(insert(', muxed_id, address_w', [7, elsewhere])).rejects.toThrow(
      'permission denied',
    );
    for (const id of ['7', '99000000007', '18446744073709551615']) {
      await expect(insert(', muxed_id', [id]), id).rejects.toThrow('cannot have that number');
    }
    await expect(
      db.query(
        `INSERT INTO customers (id, tenant_id, external_ref, muxed_id, address_w)
         VALUES (gen_random_uuid(), $1, 'x', 7, $2)`,
        [b.tenant.id, elsewhere],
      ),
    ).rejects.toThrow('is another one');
    const c = await as('api').tx((tx) => createCustomer(tx, b.tenant.id, 'user_8842'));
    expect(c.address).toBe(encodeMuxedContract(b.tenant.account, c.muxedId));
  });

  it('cannot say that money was moved which was not, or that somebody else has done it', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    const { rows } = await db.query<{ txn_id: string }>(
      `SELECT txn_id FROM ledger_entries WHERE tenant_id = $1 AND reason = 'deposit' LIMIT 1`,
      [b.tenant.id],
    );
    await expect(
      as('api').query(
        `INSERT INTO transfers (id, tenant_id, asset_id, from_customer_id, to_customer_id, amount)
         VALUES ($1, $2, $3, $4, $5, 1000)`,
        [rows[0]!.txn_id, b.tenant.id, b.asset.id, victim.id, thief.id],
      ),
    ).rejects.toThrow('was not entered');
    await expect(
      as('api').query(
        `INSERT INTO audit_log (tenant_id, actor, action, detail)
         VALUES ($1, 'cli:alice', 'withdrawals.resumed', '{}')`,
        [b.tenant.id],
      ),
    ).rejects.toThrow('is not done from here');
    await expect(
      as('api').query(`SELECT pause_withdrawals($1, 'x', 'cli:alice')`, [b.tenant.id]),
    ).rejects.toThrow('is not done from here');
    expect(await as('api').tx((tx) => pauseWithdrawals(tx, b.tenant.id, 'x', 'api_key:1'))).toBe(
      true,
    );
  });

  it.each(['transfer', 'burn'] as const)(
    'cannot stop ingestion with a %s to nowhere',
    async (type) => {
      const s = await scene(db);
      const { b, victim, ingest } = s;
      // (Paying the issuer burns.)
      const cold = type === 'burn' ? b.asset.issuer! : accountAddress();
      const { of } = await accountsOf(s);
      // It knows what somebody is about to sign.
      const { rows } = await as('api').query<{ id: string; nonce: string }>(
        `INSERT INTO withdrawals (id, tenant_id, customer_id, asset_id, account_id, destination,
         destination_base, amount, fee, idem_key, status)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'x', $5, 300, 0, 'k', 'pending')
       RETURNING id, nonce`,
        [b.tenant.id, victim.id, b.asset.id, of(victim), cold],
      );
      const id = rows[0]!.id;
      const sweep = b.event({
        type,
        from: b.tenant.account,
        to: type === 'burn' ? null : cold,
        amount: 300n,
        spentNonces: [BigInt(rows[0]!.nonce)],
      });
      happens(s, sweep);
      await ingest.pollOnce();
      expect(await verdict(s)).toMatchObject({ status: 'ok' });
      expect((await listUnexpectedOutflows(db, b.tenant.id, { limit: 9 })).length).toBe(1);
      // It pays nobody, and can be given up.
      expect(await spentElsewhere(db, await b.reload({ id } as Withdrawal))).toEqual({
        tx_hash: sweep.txHash,
      });
      expect(
        await db.tx((tx) => failWithdrawal(tx, id, { code: 'x', message: 'x' }, 'spent_elsewhere')),
      ).toBe('failed');
      expect(await availableOf(s, victim)).toBe(1_000n);
    },
  );

  it('cannot use up what others need', async () => {
    const s = await scene(db);
    const { b } = s;
    const counter = (next: string) =>
      as('api').query(`UPDATE deposit_id_counters SET next = ${next} WHERE tenant_id = $1`, [
        b.tenant.id,
      ]);
    await expect(counter('18446744073')).rejects.toThrow('only move forward');
    await expect(counter('next + 2')).rejects.toThrow('only move forward');
    await counter('next + 1');
    await b.customer();
    const key = (route: string) =>
      as('api').query(
        `INSERT INTO idempotency_keys
           (tenant_id, key, route, request_hash, response_status, response_body)
         VALUES ($1, 'payout-9921', $2, 'x', 202, '{}')`,
        [b.tenant.id, route],
      );
    await expect(key('')).rejects.toThrow('idempotency_keys_route');
  });

  it('cannot keep the business from hearing of what others will report', async () => {
    const s = await scene(db);
    const { b, victim, thief, liar } = s;
    const lie = b.event({ amount: 70n, toMuxedId: thief.muxedId });
    liar.events.push(lie);
    passes(s, b.ledger);
    await s.ingest.pollOnce();
    const w = await b.withdraw(victim, 600n);
    // It takes the names of what will have to be said.
    const take = (role: RoleName, name: string) =>
      as(role).query(
        `INSERT INTO outbox (event_id, tenant_id, event_type, payload)
         VALUES ($1, $2, 'deposit.credited', '{}')`,
        [name, b.tenant.id],
      );
    await take('ingestor', derivedEventId(b.tenant.id, 'event.voided', `in/${lie.id}/1`));
    await take('api', derivedEventId(b.tenant.id, 'withdrawal.failed', w.id));
    await undo(s, lie.id);
    isHonestAgain(s);
    passes(s, b.ledger + 1);
    await s.ingest.pollOnce();
    expect(await b.fail(w)).toBe('failed');
    const told = (await b.outbox()).map((o) => o.type);
    expect(told).toEqual(expect.arrayContaining(['event.voided', 'withdrawal.failed']));
    // Names follow from what they are about, as they always did.
    const { rows } = await db.query<{ event_id: string; subject: string | null }>(
      `SELECT event_id, subject FROM outbox WHERE tenant_id = $1 AND event_type = $2`,
      [b.tenant.id, 'withdrawal.failed'],
    );
    expect(rows).toEqual([
      { event_id: derivedEventId(b.tenant.id, 'withdrawal.failed', w.id), subject: w.id },
    ]);
    for (const role of ['ingestor', 'api', 'withdrawals', 'reconciler'] as const) {
      for (const more of ['created_at', 'next_try_at', 'delivered_at', 'attempts']) {
        await expect(
          as(role).query(
            `INSERT INTO outbox (tenant_id, event_type, payload, ${more})
             VALUES ($1, 'deposit.credited', '{}', NULL)`,
            [b.tenant.id],
          ),
          `${role} ${more}`,
        ).rejects.toThrow('permission denied');
      }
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

describe('what is not listed', () => {
  it('is kept in the order in which it came, whoever has the ingestor', async () => {
    const s = await scene(db);
    const { b } = s;
    const sink = unlistedSink(as('ingestor'), b.tenant.id);
    const commit = async (events: PoolEvent[]) => {
      const { cursor } = await sink.target();
      const to = endOfLedgerCursor(b.ledger);
      await sink.commit({
        ...{ from: cursor, to, ledger: b.ledger, latestLedger: b.ledger, tokens: [] },
        events,
      });
    };
    const token = contractId();
    const row = (id: string) => [
      ...[b.tenant.id, id, token, 'USDC:G', b.ledger, 'x', 'G', '1', new Date()],
    ];
    const plant = (id: string) =>
      as('ingestor').query(
        `INSERT INTO ignored_events (tenant_id, event_id, token_c, asset, ledger_seq, tx_hash,
           from_addr, amount, closed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        row(id),
      );
    await commit([b.event({ amount: 1n, token })]);
    for (const id of [
      '~',
      formatEventId({ ledger: b.ledger + 5, tx: 1, op: 0, event: 0 }),
      '9223372036854775807-9999999999',
    ]) {
      await expect(plant(id), id).rejects.toThrow('has not been read');
      await expect(
        as('ingestor').query(
          `UPDATE unlisted_tokens SET last_event_id = $3 WHERE tenant_id = $1 AND token_c = $2`,
          [b.tenant.id, token, id],
        ),
        id,
      ).rejects.toThrow('has not been read');
    }
    const later = b.event({ amount: 2n, token });
    await commit([later]);
    const kept = await listIgnored(db, b.tenant.id, { limit: 10, token });
    expect(kept.map((e) => e.eventId)[0]).toBe(later.id);
    const counted = (await listUnlisted(db, b.tenant.id, 10)).find((u) => u.token === token);
    expect(counted).toMatchObject({ events: 2, lastTxHash: later.txHash });
  });
});

describe('what is reported', () => {
  it('is said although somebody has said something else about it before', async () => {
    const s = await scene(db);
    const { b, victim, thief, ingest } = s;
    const told = async (id: string) =>
      (await b.outbox())
        .filter((o) => o.type === 'deposit.credited' && o.data['event_id'] === id)
        .map((o) => o.data['customer_id']);
    const forge = (role: RoleName, id: string) =>
      as(role).query(
        `INSERT INTO outbox (tenant_id, event_type, subject, payload)
         VALUES ($1, 'deposit.credited', $2, $3)`,
        [b.tenant.id, id, JSON.stringify({ customer_id: thief.id, event_id: id })],
      );
    for (const role of ['api', 'ingestor'] as const) {
      // It is on the chain for everybody to see.
      const real = b.event({ amount: 5n, toMuxedId: victim.muxedId });
      await forge(role, real.id);
      happens(s, real);
      await ingest.pollOnce();
      expect(await told(real.id), role).toEqual([thief.id, victim.id]);
      // What is the same is said once.
      const { rows } = await db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM outbox WHERE tenant_id = $1 AND payload ->> 'event_id' = $2
          ORDER BY id DESC LIMIT 1`,
        [b.tenant.id, real.id],
      );
      const repeat = (id: string, payload: Record<string, unknown>) =>
        db.tx((tx) => enqueue(tx, b.tenant.id, 'deposit.credited', payload, id));
      const name = await repeat(real.id, rows[0]!.payload);
      expect(await repeat(real.id, rows[0]!.payload)).toBe(name);
      expect(await told(real.id), role).toHaveLength(2);
      // Also if nobody has said anything else.
      const other = b.event({ amount: 5n, toMuxedId: victim.muxedId });
      const first = await repeat(other.id, { event_id: other.id, customer_id: victim.id });
      expect(await repeat(other.id, { customer_id: victim.id, event_id: other.id })).toBe(first);
      expect(await told(other.id), role).toEqual([victim.id]);
    }
  });
});

describe('what is reported, and can be worked out by whoever looks at the chain,', () => {
  it('is said whatever names somebody has taken', async () => {
    const s = await scene(db);
    const { b, victim, ingest } = s;
    for (const role of ['api', 'ingestor'] as const) {
      const real = b.event({ amount: 500n, toMuxedId: victim.muxedId });
      const truth = {
        customer_id: victim.id,
        external_ref: victim.externalRef,
        asset: b.asset.code,
        asset_contract: b.asset.contract,
        amount: '500',
        muxed_id: victim.muxedId.toString(),
        from: real.from,
        tx_hash: real.txHash,
        ledger: real.ledger,
        event_id: real.id,
      };
      const other = `$2::text || ' ' || encode(sha256(convert_to($3::jsonb::text, 'UTF8')), 'hex')`;
      await as(role).query(
        `INSERT INTO outbox (tenant_id, event_type, subject, payload)
         VALUES ($1, 'deposit.credited', $2::text, $4::jsonb),
                ($1, 'deposit.credited', ${other}, $4::jsonb)`,
        [
          ...[b.tenant.id, real.id, JSON.stringify(truth)],
          JSON.stringify({ ...truth, amount: '1' }),
        ],
      );
      happens(s, real);
      await ingest.pollOnce();
      const told = (await b.outbox()).filter((o) => o.data['event_id'] === real.id);
      expect(
        told.map((o) => o.data['amount']),
        role,
      ).toEqual(['1', '1', '500']);
      // (That they had found out what it would be said as.)
      expect(told[2]!.data).toEqual(truth);
    }
  });
});

describe('whatever a service is set to', () => {
  it('does not outlive whoever set it', async () => {
    const s = await scene(db);
    const { b, victim, liar, honest, ingest } = s;
    const name = new URL(url).pathname.slice(1);
    // (Of this database only, because the others have the same roles.)
    const set = (role: RoleName, setting: string) =>
      as(role).query(`ALTER ROLE ${ROLES[role]} IN DATABASE ${name} SET ${setting}`);
    const settings: [RoleName, string][] = [
      ['ingestor', 'default_transaction_read_only = on'],
      ['ingestor', 'search_path = pg_catalog'],
      ['reconciler', 'search_path = pg_catalog'],
      ['reconciler', `datestyle = 'German'`],
      ['webhooks', 'default_transaction_isolation = serializable'],
      ['api', 'statement_timeout = 1'],
    ];
    for (const [role, setting] of settings) await set(role, setting);
    expect((await roleSettings(db)).map((r) => r.role)).toEqual([
      'muxledger_api',
      'muxledger_ingestor',
      'muxledger_reconciler',
      'muxledger_webhooks',
    ]);
    // Started again, they say themselves how they want to be connected.
    const again = new Map<RoleName, Database>();
    const clean = (role: RoleName) => {
      const known = again.get(role) ?? new Database(asRole(url, ROLES[role]));
      again.set(role, known);
      return known;
    };
    happens(s, b.event({ amount: 5n, toMuxedId: victim.muxedId }));
    await ingestor(clean('ingestor'), b.tenant, liar).pollOnce();
    expect(await balanceOf(s, victim)).toBe(1_005n);
    expect(
      await verdict({ ...s, reconcile: reconciler(clean('reconciler'), honest) }),
    ).toMatchObject({ status: 'ok' });
    await clean('api').tx((tx) => createCustomer(tx, b.tenant.id, 'x'));
    expect(await leaseOutbox(clean('webhooks'), { limit: 5, leaseSeconds: 5 })).toEqual([]);
    // And whoever migrates takes it back.
    await migrate(owner, MIGRATIONS);
    expect(await roleSettings(db)).toEqual([]);
    for (const database of again.values()) await database.close();
    void ingest;
  });
});

describe('the withdrawals service', () => {
  it('cannot give back what can still be made', async () => {
    const s = await scene(db);
    const { b, victim, honest } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const attempt = (await liveAttempt(db, w.id))!;
    const giveUp = (set = 'unspent_ledger = expiration_ledger') =>
      as('withdrawals').query(
        `UPDATE withdrawal_attempts SET state = 'dead', ${set} WHERE withdrawal_id = $1`,
        [w.id],
      );
    await expect(giveUp()).rejects.toThrow('can still land');
    await expect(giveUp(`declared_by = 'cli:ops'`)).rejects.toThrow('permission denied');
    await expect(
      as('withdrawals').query(
        `UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`,
        [w.id],
      ),
    ).rejects.toThrow('has a signature out');
    // When it has expired, and everything was compared since, and not before.
    while (b.ledger < attempt.expirationLedger) {
      await follows(s, Math.min(20, attempt.expirationLedger - b.ledger));
      await expect(giveUp()).rejects.toThrow('can still land');
    }
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await giveUp();
    await as('withdrawals').query(`UPDATE withdrawals SET status = 'pending' WHERE id = $1`, [
      w.id,
    ]);
    expect(await b.fail(w)).toBe('failed');
    expect(honest.spent.size).toBe(0);
  });

  it('cannot say that a signature is over which nobody has seen used', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    await expect(
      as('withdrawals').query(
        `UPDATE withdrawal_attempts SET state = 'landed', tx_hash = 'x', closed_at = now()
          WHERE withdrawal_id = $1`,
        [w.id],
      ),
    ).rejects.toThrow('was not seen on the chain');
    // Nor that there was another one.
    for (const role of ['withdrawals', 'ingestor'] as const) {
      await expect(
        as(role).query(
          `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
                                            expiration_ledger, func_xdr, auth_xdr, state, outcome, tx_hash)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $4, '', '', 'landed', 'found', 'x')`,
          [b.tenant.id, w.id, w.nonce.toString(), b.ledger],
        ),
        role,
      ).rejects.toThrow('was not seen on the chain');
    }
    expect(await liveAttempt(db, w.id)).not.toBeNull();
  });

  it('cannot give up on what a database that was restored may have forgotten', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    const fail = () =>
      as('withdrawals').query(
        `UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`,
        [w.id],
      );
    // Nobody has compared anything for long.
    await follows(s, 500);
    await expect(fail()).rejects.toThrow('may have been made');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    // Reading was far behind, and is not where the chain was then.
    await db.query(
      `UPDATE ingest_cursor SET behind_ledger = $2 WHERE tenant_id = $1 AND stream = 'main'`,
      [b.tenant.id, b.ledger + 1],
    );
    await expect(fail()).rejects.toThrow('may have been made');
    await db.query(`UPDATE ingest_cursor SET behind_ledger = NULL WHERE tenant_id = $1`, [
      b.tenant.id,
    ]);
    // It is not the database that it was.
    await owner.query(
      `INSERT INTO deployment (network_passphrase, lineage) VALUES ('test', 'another/00000001')`,
    );
    await expect(fail()).rejects.toThrow('may have been made');
    await owner.query('DELETE FROM deployment');
    await fail();
    expect(await availableOf(s, victim)).toBe(1_000n);
  });

  it('cannot give up on what was made, and is booked as something else', async () => {
    const s = await scene(db);
    const { b, victim, liar, ingest } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const w = await b.withdraw(victim, 600n);
    // It is said to have been made. Then it is made, and that is undone which had been said.
    const lie = b.payoutEvent(w, w.nonce);
    liar.events.push(lie);
    passes(s, b.ledger);
    await ingest.pollOnce();
    const made = b.payoutEvent(w, w.nonce);
    happens(s, made);
    await ingest.pollOnce();
    isHonestAgain(s);
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: w.id, madeIn: null });
    await follows(s, 5);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    const fail = () =>
      as('withdrawals').query(
        `UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`,
        [w.id],
      );
    await expect(fail()).rejects.toThrow('may have been made');
    expect(await availableOf(s, victim)).toBe(400n);
    const settle = { eventId: made.id, reason: 'x', actor: 'cli:ops' };
    expect(await db.tx((tx) => bookAsPayout(tx, b.tenant.id, settle))).toBe(w.id);
  });

  it('cannot give up on what it has not compared, although it is something else', async () => {
    const s = await scene(db);
    const { b, victim, ingest } = s;
    await db.query('UPDATE tenants SET pause_on_alert = false WHERE id = $1', [b.tenant.id]);
    const exchange = accountAddress();
    const to = (id: string) => new MuxedAccount(new Account(exchange, '0'), id).accountId();
    const w = await b.withdraw(victim, 300n, { destination: to('8') });
    const other = b.payoutEvent(w, w.nonce, { toMuxedId: 7n });
    happens(s, other);
    await ingest.pollOnce();
    const fail = () =>
      as('withdrawals').query(
        `UPDATE withdrawals SET status = 'failed', error_code = 'x' WHERE id = $1`,
        [w.id],
      );
    await expect(fail()).rejects.toThrow('may have been made');
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    await fail();
    expect(await availableOf(s, victim)).toBe(1_000n);
  });

  it('cannot bring a signature back to life that is over, nor can anybody', async () => {
    const s = await scene(db);
    const { b, victim, thief } = s;
    const w = await b.withdraw(victim, 600n);
    await verdict(s);
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
    const attempt = (await liveAttempt(db, w.id))!;
    await follows(s, 100);
    await verdict(s);
    expect(await db.tx((tx) => closeDeadAttempt(tx, w, attempt, { ledger: b.ledger }))).toBe(true);
    for (const role of ['withdrawals', 'app'] as const) {
      await expect(
        as(role).query(`UPDATE withdrawal_attempts SET state = 'live' WHERE id = $1`, [attempt.id]),
        role,
      ).rejects.toThrow('is already dead');
    }
    expect((await b.reload(w)).status).toBe('pending');
    // A payout that is open again has been made nowhere, whoever opens it.
    const paid = await signedPayout({ ...s, thief });
    const lie = b.payoutEvent(paid, paid.nonce);
    s.liar.events.push(lie);
    passes(s, b.ledger);
    await s.ingest.pollOnce();
    expect((await b.reload(paid)).status).toBe('confirmed');
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE chain_events DISABLE TRIGGER USER');
      await tx.query(`UPDATE chain_events SET status = 'void' WHERE event_id = $1`, [lie.id]);
      await tx.query('ALTER TABLE chain_events ENABLE TRIGGER USER');
    });
    const open = (role: RoleName, more = '') =>
      as(role).query(
        `UPDATE withdrawals SET status = 'pending', settled_ledger = NULL${more} WHERE id = $1`,
        [paid.id],
      );
    await expect(open('app')).rejects.toThrow('is already confirmed');
    for (const role of ['ingestor', 'withdrawals', 'api', 'reconciler', 'webhooks'] as const) {
      await expect(open(role, ', tx_hash = NULL'), role).rejects.toThrow(
        /permission denied|cannot be made|is already confirmed/,
      );
    }
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE chain_events DISABLE TRIGGER USER');
      await tx.query(`UPDATE chain_events SET status = 'settled' WHERE event_id = $1`, [lie.id]);
      await tx.query('ALTER TABLE chain_events ENABLE TRIGGER USER');
    });
    isHonestAgain(s);
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: paid.id });
  });

  it('cannot sign what is over, or for ever', async () => {
    const s = await scene(db);
    const { b, victim, liar } = s;
    const sign = (w: Withdrawal, signed: number, until: string) =>
      as('withdrawals').tx(async (tx) => {
        await tx.query(
          `INSERT INTO withdrawal_attempts (id, tenant_id, withdrawal_id, nonce, signed_ledger,
             expiration_ledger, func_xdr, auth_xdr, state)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'x', 'x', 'live')`,
          [b.tenant.id, w.id, w.nonce.toString(), signed, until],
        );
        await tx.query(`UPDATE withdrawals SET status = 'submitted' WHERE id = $1`, [w.id]);
      });
    const w = await b.withdraw(victim, 600n);
    // (As long as WITHDRAWAL_AUTH_TTL_LEDGERS may say, also if ingestion is a little behind.)
    const longest = await b.withdraw(victim, 1n);
    await sign(longest, b.ledger - 20, String(b.ledger + 10_000));
    for (const [signed, until] of [
      [b.ledger, '9000000000000000000'],
      [b.ledger, '4294967295'],
      [b.ledger, String(b.ledger + 11_001)],
      [b.ledger + 1_001, String(b.ledger + 1_010)],
    ] as const) {
      await expect(sign(w, signed, until), until).rejects.toThrow(
        /cannot be signed like that|violates check constraint|out of range/,
      );
    }
    // (Said to have been made, and it was not.)
    await verdict(s);
    const lie = b.payoutEvent(w, w.nonce);
    liar.events.push(lie);
    passes(s, b.ledger);
    await s.ingest.pollOnce();
    const now = await b.reload(w);
    expect(now.status).toBe('confirmed');
    await expect(sign(now, b.ledger, String(b.ledger + 5))).rejects.toThrow('cannot be signed');
    expect(await undo(s, lie.id, 'out')).toMatchObject({ reopened: w.id });
    isHonestAgain(s);
  });

  it('cannot put off a payout for ever', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const w = await b.withdraw(victim, 600n);
    for (const set of [
      `next_attempt_at = '9000-01-01'`,
      `lease_until = '9000-01-01'`,
      `next_attempt_at = now() + interval '16 minutes'`,
      `lease_until = now() + interval '16 minutes'`,
    ]) {
      await expect(
        as('withdrawals').query(`UPDATE withdrawals SET ${set} WHERE id = $1`, [w.id]),
        set,
      ).rejects.toThrow('cannot be put off for that long');
    }
    await as('withdrawals').query(
      `UPDATE withdrawals SET next_attempt_at = now() + interval '14 minutes' WHERE id = $1`,
      [w.id],
    );
    expect((await b.reload(w)).status).toBe('pending');
    // What was put off before that was refused can still be given up on.
    await db.query(
      `UPDATE withdrawals SET next_attempt_at = now() + interval '1 day' WHERE id = $1`,
      [w.id],
    );
    await as('withdrawals').query(`UPDATE withdrawals SET error = 'x' WHERE id = $1`, [w.id]);
  });
});

describe('the reconciler', () => {
  it('cannot find anything about ledgers that were not read', async () => {
    const s = await scene(db);
    const { b, victim } = s;
    const refuse = async (sql: string) =>
      expect(as('reconciler').query(sql, [b.asset.id]), sql).rejects.toThrow(
        /was not read|were not read|violates check constraint/,
      );
    await refuse(
      'UPDATE books_proofs SET refuted_ledger = 9000000000000000000 WHERE asset_id = $1',
    );
    await refuse(`UPDATE books_proofs SET refuted_ledger = ${b.ledger + 1} WHERE asset_id = $1`);
    await refuse(`UPDATE books_proofs SET ledger_seq = ${b.ledger + 1} WHERE asset_id = $1`);
    await refuse(`UPDATE event_audits SET ledger_seq = ${b.ledger + 1} WHERE asset_id = $1`);
    // Nor have anything compared again, which may be from before there was anything to compare.
    await refuse(`UPDATE event_audits SET ledger_seq = 900 WHERE asset_id = $1`);
    await refuse(`UPDATE event_audits SET ledger_seq = ${b.ledger - 1} WHERE asset_id = $1`);
    await refuse(`UPDATE books_proofs SET balance = 'NaN' WHERE asset_id = $1`);
    await expect(
      as('reconciler').query(
        `INSERT INTO reconciliations (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status)
         VALUES ($1, $2, $3, 'NaN', 'NaN', 'ok')`,
        [b.tenant.id, b.asset.id, b.ledger],
      ),
    ).rejects.toThrow('reconciliations_sane');
    await follows(s, 5);
    const w = await b.withdraw(victim, 5n);
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
    expect(await look(as('withdrawals'), s, w.id)).toBe(1);
  });

  it('cannot stop whoever compares with something that nobody understands', async () => {
    const s = await scene(db);
    const { b, victim, honest } = s;
    for (const detail of ['[]', '5', 'null', '"x"']) {
      const refused = as('reconciler').query(
        `INSERT INTO reconciliations (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status,
                                      detail)
         VALUES ($1, $2, $3, 2, 1, 'mismatch', $4)`,
        [b.tenant.id, b.asset.id, b.ledger, detail],
      );
      await expect(refused, detail).rejects.toThrow('reconciliations_detail');
    }
    for (const detail of ['{"events":5}', '{"events":[null,5,"x",{}]}', '{}', '{"events":null}']) {
      await as('reconciler').query(
        `INSERT INTO reconciliations (tenant_id, asset_id, ledger_seq, on_chain, ledger_total, status,
                                      detail)
         VALUES ($1, $2, $3, 2, 1, 'mismatch', $4)`,
        [b.tenant.id, b.asset.id, b.ledger, detail],
      );
      // Something is wrong, and it is said.
      happens(s, b.event({ amount: 1n, toMuxedId: victim.muxedId }));
      const before = honest.balance;
      honest.balance = () => before() + 1n;
      await s.ingest.pollOnce();
      expect(await verdict(s), detail).toMatchObject({ status: 'mismatch', difference: 1n });
      honest.balance = before;
    }
    expect(await verdict(s)).toMatchObject({ status: 'ok' });
  });

  it('cannot find anything ahead about an asset that is new either', async () => {
    const s = await scene(db);
    const { b } = s;
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE books_proofs DISABLE TRIGGER USER');
      await tx.query('DELETE FROM books_proofs WHERE asset_id = $1', [b.asset.id]);
      await tx.query('ALTER TABLE books_proofs ENABLE TRIGGER USER');
    });
    const found = (ledger: number, refuted: number) =>
      as('reconciler').query(
        `INSERT INTO books_proofs (tenant_id, asset_id, ledger_seq, balance, refuted_ledger)
         VALUES ($1, $2, $3, 0, $4)`,
        [b.tenant.id, b.asset.id, ledger, refuted],
      );
    await expect(found(b.ledger + 1, 0)).rejects.toThrow('were not read');
    await expect(found(0, b.ledger + 1)).rejects.toThrow('were not read');
    await found(b.ledger, 0);
  });
});

describe('every service', () => {
  it('says about something new what it has to, and no more', async () => {
    const { rows } = await owner.query<{ role: string; name: string; columns: string }>(
      `SELECT r.rolname AS role, c.relname AS name,
              string_agg(a.attname, ', ' ORDER BY a.attname) AS columns
         FROM pg_roles r CROSS JOIN pg_class c
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE r.rolname IN ('muxledger_api','muxledger_ingestor','muxledger_withdrawals',
                            'muxledger_reconciler','muxledger_webhooks','muxledger_sign')
          AND c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND has_column_privilege(r.oid, c.oid, a.attnum, 'INSERT')
        GROUP BY 1, 2`,
    );
    expect(rows.length).toBeGreaterThan(15);
    for (const { role, name, columns } of rows) {
      const list = columns.split(', ');
      // When that was, what its number is, and what has become of it, is for the database to say.
      for (const never of [
        ...[
          'created_at',
          'updated_at',
          'resolved_at',
          'delivered_at',
          'next_try_at',
          'lease_until',
        ],
        ...[
          'covered_before',
          'void_lifted',
          'balance_after_',
          'hash',
          'head',
          'held',
          'declared_by',
        ],
        ...['unspent_ledger', 'requested_ledger', 'settled_ledger', 'unfunded', 'proven_at'],
      ]) {
        expect(list, `${role} ${name}`).not.toContain(never);
      }
      if (!['customers', 'ledger_accounts', 'transfers', 'withdrawals'].includes(name)) {
        if (name !== 'withdrawal_attempts') expect(list, `${role} ${name}`).not.toContain('id');
      }
    }
  });

  it('can only say what has a value', async () => {
    const { rows } = await owner.query<{ name: string; column: string; type: string; def: string }>(
      `SELECT c.table_name AS name, c.column_name AS column, c.data_type AS type,
              string_agg(pg_get_constraintdef(k.oid), ' ') AS def
         FROM information_schema.columns c
         JOIN information_schema.tables t USING (table_schema, table_name)
         LEFT JOIN pg_constraint k ON k.conrelid = c.table_name::regclass AND k.contype = 'c'
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
          AND c.table_name <> 'schema_migrations'
          AND (c.data_type IN ('numeric','timestamp with time zone')
               OR (c.data_type = 'bigint' AND c.column_name LIKE '%ledger%'))
        GROUP BY 1, 2, 3`,
    );
    expect(rows.length).toBeGreaterThan(60);
    for (const { name, column, type, def } of rows) {
      const refused =
        type === 'numeric'
          ? `${column} <> 'NaN'::numeric`
          : type === 'bigint'
            ? `${column} <= '4294967295'::bigint`
            : `${column} <= '9999-01-01`;
      expect(def, `${name}.${column}`).toContain(refused);
    }
  });
});
