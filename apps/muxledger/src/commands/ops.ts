import {
  acceptEvents,
  adjust,
  audit,
  type BookedEvent,
  bookAsPayout,
  bookedElsewhere,
  booksDigest,
  checkInvariants,
  comparedThrough,
  type Database,
  declareUnpaid,
  failWithdrawal,
  getBookedEvent,
  getCursor,
  getWithdrawal,
  hasPool,
  latestReconciliations,
  listAssets,
  listBookings,
  listLosses,
  listTenants,
  listUndone,
  listUnexpectedOutflows,
  listWithdrawals,
  MAX_APART,
  noticeGap,
  type PooledTenant,
  parseAmount,
  pinNetwork,
  pooled,
  reinstateEvent,
  resolveAsset,
  rewindCursor,
  roleSettings,
  migrate as runMigrations,
  spentBy,
  spentElsewhere,
  voidEvent,
  type Withdrawal,
} from '@muxledger/core';
import { Reconciler } from '@muxledger/reconciler';
import {
  closeTime,
  decodeTokenEvent,
  type EventSource,
  EventWindowExpiredError,
  findEvent,
  type RpcClient,
  RpcEventSource,
  readContextRules,
  readContractInstance,
  readGuardians,
  readNonce,
  readPayoutStatus,
  SimulationError,
} from '@muxledger/stellar';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import pino from 'pino';
import { parse, UsageError } from '../args.js';
import { authTtlLedgers, loadConfig, migrationsDir, read, required } from '../config.js';
import { rpcFor } from '../services.js';
import { resolveSigner } from '../signers.js';
import { type Command, findTenant, operator, print, withDatabase } from './shared.js';
import { archiveSource, archiveUse, connect } from './tenants.js';

export const migrate: Command = async (argv) => {
  parse(argv, {}, []);
  await withDatabase(async (db) => {
    const { applied, total } = await runMigrations(db, migrationsDir());
    const passphrase = read(process.env, 'STELLAR_NETWORK_PASSPHRASE');
    if (passphrase) await pinNetwork(db, passphrase);
    print(
      applied.length > 0 ? `applied ${applied.join(', ')}` : `up to date (${total} migrations)`,
    );
  });
};

/**
 * Re-derives every balance from its entries, and prints a digest of all of them. Exits with
 * 1 if anything disagrees, or if the books are not what they were at an earlier digest.
 */
export const verify: Command = async (argv) => {
  const { options } = parse(argv, { against: { multiple: true } }, []);
  await withDatabase(async (db) => {
    for (const earlier of options.against) {
      const through = /^(\d+):[0-9a-f]*$/.exec(earlier)?.[1];
      if (!through) throw new UsageError('--against wants a digest that verify has printed');
      if ((await booksDigest(db, undefined, through)) !== earlier) {
        print(`FAIL: entries up to ${through} are not what they were`);
        process.exitCode = 1;
      }
    }
    const violations = await checkInvariants(db);
    if (violations.length > 0) {
      print(violations);
      process.exitCode = 1;
      return;
    }
    print(`ok: all ledger invariants hold; digest ${await booksDigest(db)}`);
  });
};

/** Compares books and chain now. Exits with 1 unless they were compared, and are the same. */
export const reconcile: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant']);
  // The one that the service asks. Another opinion would overrule it.
  const { rpc, networkPassphrase } = await connect('reconcile');
  const archive = await archiveSource();
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const failed: { asset: string; status: 'error'; reason: string }[] = [];
    const reconciler = new Reconciler({
      db,
      rpc,
      ...(archive && { archive }),
      networkPassphrase,
      logger: pino({ level: 'silent' }),
      onError: (error, asset) => {
        const reason = error instanceof Error ? error.message : String(error);
        failed.push({ asset: asset.code, status: 'error', reason });
      },
    });
    const results = [...(await reconciler.reconcileTenant(tenant.id)), ...failed];
    print(results);
    if (results.some((r) => r.status !== 'ok')) process.exitCode = 1;
  });
};

/** Corrects the books with a new entry. */
export const adjustBooks: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    {
      asset: {},
      from: {},
      to: {},
      amount: {},
      reason: {},
      key: { optional: true },
      for: { optional: true },
    },
    ['tenant'],
  );
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const amount = parseAmount(options.amount);
    print(
      await db.tx((tx) =>
        adjust(tx, tenant.id, {
          asset: options.asset,
          from: options.from,
          to: options.to,
          amount,
          reason: options.reason,
          actor: operator(),
          ...(options.key && { key: options.key }),
          ...(options.for && { for: options.for }),
        }),
      ),
    );
  });
};

/** Reads ledgers again, to book events that an RPC left out. Changes nothing otherwise. */
export const rewind: Command = async (argv) => {
  const { options, args } = parse(argv, { 'to-ledger': {}, reason: {} }, ['tenant']);
  const toLedger = Number(options['to-ledger']);
  if (!Number.isSafeInteger(toLedger) || toLedger < 1) {
    throw new UsageError('--to-ledger must be a ledger number');
  }
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const opened = Math.min(...(await listAssets(db, tenant.id)).map((a) => a.openingLedger));
    if (toLedger < opened) {
      throw new UsageError(
        `nothing before ledger ${opened} is booked, so there is nothing to read`,
      );
    }
    const { oldestLedger } = await (await connect()).rpc.getHealth();
    if (toLedger + 1 < oldestLedger && !read(process.env, 'BACKFILL_RPC_URL')) {
      throw new UsageError(
        `the RPC only has ledgers from ${oldestLedger}; set BACKFILL_RPC_URL to read earlier ones`,
      );
    }
    const compared = (await (await connect('reconcile')).rpc.getHealth()).oldestLedger;
    const { ledgerSeq } = await getCursor(db, tenant.id, 'main');
    // Whatever has been claimed before, this is where the chain is.
    const tip = await chainTip();
    if (toLedger > tip) throw new UsageError(`the chain is at ledger ${tip}`);
    const moved = await db.tx(async (tx) => {
      const ok = await rewindCursor(tx, tenant.id, toLedger, tip);
      if (ok) {
        await audit(tx, tenant.id, {
          actor: operator(),
          action: 'ingestion.rewound',
          detail: { from_ledger: ledgerSeq, to_ledger: toLedger, reason: options.reason },
        });
      }
      return ok;
    });
    if (!moved) throw new UsageError(`ingestion is at ledger ${ledgerSeq}, not past ${toLedger}`);
    print({
      from_ledger: ledgerSeq,
      to_ledger: toLedger,
      ...(toLedger + 1 < compared &&
        !archiveUse() && {
          note:
            `RECONCILE_RPC_URL has events only from ledger ${compared}; payouts wait until those ` +
            'before were accepted (event accept), or compared with RECONCILE_BACKFILL_RPC_URL',
        }),
    });
  });
};

/** A chain that has not moved for so long is an RPC that is stuck. */
const MAX_AGE_MS = 120_000;

/** Where the chain is, if those who are asked agree. */
async function chainTip(): Promise<number> {
  const [live, other] = await Promise.all([
    connect().then(({ rpc }) => rpc.getLatestLedger()),
    connect('reconcile').then(({ rpc }) => rpc.getLatestLedger()),
  ]);
  if (Math.abs(live - other) > MAX_APART) {
    throw new UsageError(
      `STELLAR_RPC_URL says that the chain is at ledger ${live}, and RECONCILE_RPC_URL says ` +
        `${other}; replace the one that is wrong first`,
    );
  }
  return Math.max(live, other);
}

/**
 * What the chain has in the place of an event that was booked. What it spent is part of it:
 * nobody may know that any more.
 */
async function lookUp(
  tenant: PooledTenant,
  booked: BookedEvent,
): Promise<'same' | 'other' | 'unknown_nonces' | 'nothing'> {
  const { rpc } = await connect('reconcile');
  const health = await rpc.getHealth();
  if (booked.ledger > health.latestLedger + MAX_APART) {
    const closed = closeTime(health.latestLedgerCloseTime);
    if (!closed || Date.now() - closed.getTime() > MAX_AGE_MS) {
      throw new UsageError(`RECONCILE_RPC_URL is stuck at ledger ${health.latestLedger}`);
    }
    return 'nothing'; // that ledger has not come yet
  }
  let source: EventSource = new RpcEventSource({ rpc });
  const find = () => findEvent(source, tenant.account, { id: booked.eventId, token: booked.token });
  const found = await find().catch(async (error: unknown) => {
    if (!(error instanceof EventWindowExpiredError)) throw error;
    const archive = await archiveSource();
    if (!archive) {
      throw new UsageError(
        `RECONCILE_RPC_URL does not have ledger ${booked.ledger} any more; set ` +
          'RECONCILE_BACKFILL_RPC_URL, or look it up on an explorer, and say --unverified yes',
      );
    }
    source = archive;
    return find();
  });
  if (!found) return 'nothing';
  const decoded = decodeTokenEvent(found.topics, found.data);
  const same =
    decoded.ok &&
    found.txHash === booked.txHash &&
    decoded.event.type === booked.type &&
    decoded.event.from === booked.from &&
    decoded.event.to === booked.to &&
    decoded.event.amount === booked.amount &&
    decoded.event.toMuxedId === booked.toMuxedId;
  if (!same) return 'other';
  if (booked.direction === 'in' || !booked.spentNonces) return 'same';
  const spent = (from: EventSource) =>
    from.spentNonces(booked.txHash, booked.ledger, tenant.account).catch(() => null);
  let nonces = await spent(source);
  if (!nonces) {
    const archive = await archiveSource();
    nonces = archive && (await spent(archive));
  }
  if (!nonces) return 'unknown_nonces';
  const set = (list: bigint[]) => [...new Set(list)].sort().join();
  return set(nonces) === set(booked.spentNonces) ? 'same' : 'other';
}

const NONCES_UNKNOWN =
  'the chain has this event, but nobody can say any more what it spent; set ' +
  'RECONCILE_BACKFILL_RPC_URL, or look it up, and say --unverified yes';

function parseDirection(value: string): 'in' | 'out' {
  if (value !== 'in' && value !== 'out') throw new UsageError('--direction must be in or out');
  return value;
}

/**
 * Undoes an event that never happened. The chain is asked first, through the RPC that
 * balances are read from: what it knows cannot be undone.
 */
export const eventVoid: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    { direction: {}, reason: {}, unverified: { default: 'no' } },
    ['tenant', 'event-id'],
  );
  const direction = parseDirection(options.direction);
  const { reason } = options;
  const eventId = args['event-id'];
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const booked = await getBookedEvent(db, tenant.id, eventId, direction);
    if (!booked) throw new UsageError('no such event');
    const notes: string[] = [];
    if (options.unverified !== 'yes') {
      const found = await lookUp(tenant, booked);
      if (found === 'same') {
        throw new UsageError('the chain has this event, so it cannot be undone');
      }
      if (found === 'unknown_nonces') throw new UsageError(NONCES_UNKNOWN);
      if (found !== 'nothing') {
        notes.push(
          `the chain has something else there; rewind to ledger ${booked.ledger - 1} to book it`,
        );
      }
    }
    print({ ...(await undo(db, tenant, booked, reason, notes)) });
  });
};

/** Undoes the booking of an event that the chain does not have. */
async function undo(
  db: Database,
  tenant: PooledTenant,
  booked: BookedEvent,
  reason: string,
  notes: string[] = [],
) {
  const { eventId, direction } = booked;
  // What it was really made in may be booked already, as something else.
  const elsewhere =
    booked.withdrawalId &&
    (await bookedElsewhere(db, await getWithdrawal(db, tenant.id, booked.withdrawalId)));
  const candidate = elsewhere && (await getBookedEvent(db, tenant.id, elsewhere, 'out'));
  // (Whoever cannot say is no reason not to undo this one.)
  const there = candidate && (await lookUp(tenant, candidate).catch(() => null));
  const madeIn = there === 'same' ? elsewhere : null;
  if (elsewhere && !madeIn) {
    notes.push(
      `event ${elsewhere} looks like this payout, but the chain does not say so: undo it as well, ` +
        'or see event settle',
    );
  }
  const moved = await db.tx((tx) =>
    voidEvent(tx, tenant.id, { eventId, direction, reason, actor: operator(), madeIn }),
  );
  if (moved.madeIn) {
    notes.push(`its payout was made in event ${moved.madeIn}, which is booked as that now`);
  } else if (moved.reopened) {
    notes.push('its payout is open again: it is paid, or fails, as if it had never been said');
  }
  if (moved.unfunded.length > 0) {
    notes.push(
      'these payouts are not made any more; cancel them with withdrawal fail, those that are ' +
        'signed when their signatures have expired',
    );
  }
  return {
    event_id: eventId,
    taken_from_customer: moved.fromCustomer,
    moved_to_suspense: moved.suspense,
    ...(moved.unfunded.length > 0 && { payouts_without_money: moved.unfunded }),
    ...(moved.reopened && { reopened: moved.reopened }),
    ...(notes.length > 0 && { notes }),
  };
}

/**
 * Undoes all that was booked and the chain does not have, as far as RECONCILE_RPC_URL says so. For
 * when there is more of it than anybody can go through one by one.
 */
export const eventVoidAll: Command = async (argv) => {
  const { options, args } = parse(argv, { asset: {}, reason: {}, yes: { default: 'no' } }, [
    'tenant',
  ]);
  const { rpc, networkPassphrase } = await connect('reconcile');
  const archive = await archiveSource();
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const asset = await resolveAsset(db, tenant.id, options.asset);
    const reconciler = new Reconciler({
      db,
      rpc,
      ...(archive && { archive }),
      networkPassphrase,
      logger: pino({ level: 'silent' }),
    });
    let undone = 0;
    let earliest = Number.POSITIVE_INFINITY;
    for (;;) {
      const { differences, unknown } = await reconciler.differences(asset);
      if (unknown !== undefined) {
        throw new UsageError(
          `cannot compare with the chain at the moment: ${unknown} (${undone} events were undone)`,
        );
      }
      const wrong = differences.filter(({ what }) => what === 'not_on_chain');
      if (wrong.length > 0 && options.yes !== 'yes') {
        print(wrong.slice(0, 20));
        throw new UsageError(
          `the chain does not have ${wrong.length} events that are booked, and there may be more. ` +
            'Look some of them up on an explorer. If RECONCILE_RPC_URL is right: --yes yes',
        );
      }
      const before = undone;
      for (const { event_id: eventId, direction, ledger } of wrong) {
        const booked = await getBookedEvent(db, tenant.id, eventId, direction);
        if (!booked || booked.status === 'void') continue;
        await undo(db, tenant, booked, options.reason);
        undone += 1;
        earliest = Math.min(earliest, ledger);
      }
      if (undone === before) break;
    }
    print({
      undone,
      ...(undone > 0 && {
        note: `rewind to ledger ${earliest - 1} to book what the chain has there; see event losses`,
      }),
    });
  });
};

/** Takes back that an event was undone, if the chain has it after all. */
export const eventReinstate: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    { direction: {}, reason: {}, unverified: { default: 'no' } },
    ['tenant', 'event-id'],
  );
  const direction = parseDirection(options.direction);
  const eventId = args['event-id'];
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const bookings = await listBookings(db, tenant.id, eventId, direction);
    if (bookings.length === 0) throw new UsageError('no such event');
    // It may have been undone more than once, and only one of them was right. (The last, says
    // whoever has not asked.)
    let right: BookedEvent | undefined;
    for (const booked of bookings) {
      right ??=
        options.unverified === 'yes' || (await lookUp(tenant, booked)) === 'same'
          ? booked
          : undefined;
    }
    if (!right) throw new UsageError('the chain does not have this event as it was booked');
    const { row } = right;
    const { ledger } = await db.tx((tx) =>
      reinstateEvent(tx, tenant.id, {
        eventId,
        direction,
        row,
        reason: options.reason,
        actor: operator(),
      }),
    );
    print({ event_id: eventId, note: `rewind to ledger ${ledger - 1} to book it` });
  });
};

/** Takes back whatever was undone and the chain has after all: it was the second RPC that was wrong. */
export const eventReinstateAll: Command = async (argv) => {
  const { options, args } = parse(argv, { asset: {}, reason: {} }, ['tenant']);
  const { reason } = options;
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const asset = await resolveAsset(db, tenant.id, options.asset);
    let reinstated = 0;
    let earliest = Number.POSITIVE_INFINITY;
    const unknown: string[] = [];
    for (const { eventId, direction } of await listUndone(db, tenant.id, asset.id)) {
      for (const booked of await listBookings(db, tenant.id, eventId, direction)) {
        const found = await lookUp(tenant, booked);
        if (found === 'unknown_nonces') unknown.push(eventId);
        if (found !== 'same') continue;
        const which = { eventId, direction, row: booked.row, reason, actor: operator() };
        await db.tx((tx) => reinstateEvent(tx, tenant.id, which));
        reinstated += 1;
        earliest = Math.min(earliest, booked.ledger);
        break;
      }
    }
    print({
      reinstated,
      ...(reinstated > 0 && { note: `rewind to ledger ${earliest - 1} to book them` }),
      ...(unknown.length > 0 && { what_they_spent_is_not_known: unknown.slice(0, 20) }),
    });
  });
};

/**
 * Books money that left as the payout that it was, if the chain has it. It was not recognised
 * when it was read.
 */
export const eventSettle: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {}, unverified: { default: 'no' } }, [
    'tenant',
    'event-id',
  ]);
  const eventId = args['event-id'];
  const { reason } = options;
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const booked = await getBookedEvent(db, tenant.id, eventId, 'out');
    if (!booked) throw new UsageError('no such event');
    const found = options.unverified === 'yes' ? 'same' : await lookUp(tenant, booked);
    if (found === 'unknown_nonces') throw new UsageError(NONCES_UNKNOWN);
    if (found !== 'same') {
      throw new UsageError('the chain does not have this event as it was booked');
    }
    const payout = await db.tx((tx) =>
      bookAsPayout(tx, tenant.id, { eventId, reason, actor: operator() }),
    );
    print({ event_id: eventId, settled: payout });
  });
};

/** What was lost and nobody has borne: what was spent of what never came, and what just left. */
export const eventLosses: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant']);
  await withDatabase(async (db) =>
    print(await listLosses(db, (await findTenant(db, args.tenant)).id)),
  );
};

/**
 * A human's word that events were booked as they happened, for ledgers that no RPC has any
 * more. The reconciler compares what comes after them.
 */
export const eventAccept: Command = async (argv) => {
  const { options, args } = parse(argv, { asset: {}, 'through-ledger': {}, reason: {} }, [
    'tenant',
  ]);
  const through = Number(options['through-ledger']);
  if (!Number.isSafeInteger(through) || through < 1) {
    throw new UsageError('--through-ledger must be a ledger number');
  }
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const asset = await resolveAsset(db, tenant.id, options.asset);
    const { from } = await db.tx((tx) =>
      acceptEvents(tx, asset, { through, reason: options.reason, actor: operator() }),
    );
    print({ asset: asset.code, accepted_after_ledger: from, accepted_through_ledger: through });
  });
};

/** Money that left the pool without being a payout of ours. */
export const outflows: Command = async (argv) => {
  const { options, args } = parse(argv, { limit: { default: '100' } }, ['tenant']);
  const limit = Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a number');
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    print(await listUnexpectedOutflows(db, tenant.id, { limit }));
  });
};

const wasMadeIn = (eventId: string) =>
  `this payout was made, in event ${eventId}, which is booked as something else; ` +
  `to book it as what it is: event settle <tenant> ${eventId}`;

/** Gives up on a payout that was never signed, releasing its hold. */
export const withdrawalFail: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {}, despite: { multiple: true } }, [
    'tenant',
    'withdrawal-id',
  ]);
  const { reason, despite } = options;
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const withdrawal = await getWithdrawal(db, tenant.id, args['withdrawal-id']);
    const { rpc } = await connect('reconcile');
    await cancel(db, rpc, tenant, withdrawal, reason, despite);
    print('cancelled');
  });
};

/** Cancels a payout, or says why it cannot be. */
async function cancel(
  db: Database,
  rpc: RpcClient,
  tenant: PooledTenant,
  withdrawal: Withdrawal,
  reason: string,
  despite: string[] = [],
): Promise<void> {
  // This database may have forgotten that it was signed.
  const { spent, ledger } = await readNonce(rpc, tenant.account, withdrawal.nonce);
  const elsewhere = await spentElsewhere(db, withdrawal, despite);
  const open = ['pending', 'submitted'].includes(withdrawal.status);
  if (open && typeof elsewhere === 'object' && 'fits' in elsewhere) {
    throw new UsageError(
      `${wasMadeIn(elsewhere.fits)}; if it is certain that it is not, add --despite ${elsewhere.fits}`,
    );
  }
  if (withdrawal.status === 'pending' && spent && elsewhere === 'no') {
    throw new UsageError(
      'the chain says that this payout was made; it settles when ingestion gets there, ' +
        'and if it does not, use another RPC and rewind',
    );
  }
  const result = await db.tx(async (tx) => {
    const failure = { code: 'cancelled', message: reason };
    const unmade =
      elsewhere === 'no'
        ? { unspentAt: ledger, signatureLedgers: authTtlLedgers(), despite }
        : 'spent_elsewhere';
    const outcome = await failWithdrawal(tx, withdrawal.id, failure, unmade);
    if (outcome === 'failed') {
      await audit(tx, tenant.id, {
        actor: operator(),
        action: 'withdrawal.cancelled',
        target: withdrawal.id,
        detail: { reason, ...(despite.length > 0 && { despite }) },
      });
    }
    return outcome;
  });
  if (result === 'failed') return;
  if (result === 'unproven') {
    throw new UsageError(
      'the books have not been found to match the chain lately, so it is not certain that ' +
        'this payout was not made; see reconcile',
    );
  }
  if (result === 'not_reading') {
    throw new UsageError(
      'nobody is reading the chain, so it is not certain that this payout was not made; start ' +
        'the ingestor',
    );
  }
  if (result === 'replaced') await noticeGap(db, await chainTip());
  if (result === 'replaced' || typeof result === 'object') {
    const until = typeof result === 'object' ? result.until : ledger + authTtlLedgers();
    throw new UsageError(
      'this database was restored, or took over from another, or nobody was reading the chain for a ' +
        `while: it may have forgotten a signature, which can be valid until ledger ${until}; try again then`,
    );
  }
  throw new UsageError(
    withdrawal.status === 'submitted'
      ? 'this payout is signed and can still happen; it will resolve when its signature expires'
      : `this payout is ${withdrawal.status}`,
  );
}

/** Cancels all payouts that were asked for since a moment, when somebody else had the API. */
export const withdrawalFailAll: Command = async (argv) => {
  const { options, args } = parse(argv, { since: {}, reason: {}, yes: { default: 'no' } }, [
    'tenant',
  ]);
  const since = new Date(options.since);
  if (Number.isNaN(since.getTime())) throw new UsageError('--since must be a time');
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const asked: Withdrawal[] = [];
    for (let before: string | undefined; ; ) {
      const page = await listWithdrawals(db, tenant.id, {
        limit: 200,
        status: 'pending',
        ...(before && { before }),
      });
      asked.push(...page.filter((w) => w.createdAt >= since));
      before = page.at(-1)?.id;
      // (They are listed in the order of their IDs, which is nearly that of time.)
      if (page.length < 200) break;
    }
    if (options.yes !== 'yes') {
      const shown = asked.slice(0, 20).map(({ id, externalRef, asset, amount, destination }) => ({
        ...{ id, external_ref: externalRef, asset, amount, destination },
      }));
      print(shown);
      throw new UsageError(
        `${asked.length} payouts that were asked for since then are waiting. ` +
          'If nobody wants any of them: --yes yes',
      );
    }
    const { rpc } = await connect('reconcile');
    let cancelled = 0;
    const refused: { id: string; why: string }[] = [];
    let stopped: string | null = null;
    for (const withdrawal of asked) {
      try {
        await cancel(db, rpc, tenant, withdrawal, options.reason);
        cancelled += 1;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        refused.push({ id: withdrawal.id, why });
        if (error instanceof UsageError) continue;
        stopped = `${asked.length - cancelled - refused.length} were not looked at: say it again`;
        break;
      }
    }
    print({
      cancelled,
      ...(refused.length > 0 && { not_cancelled: refused }),
      ...(stopped && { stopped }),
    });
    if (refused.length > 0) process.exitCode = 1;
  });
};

/**
 * A human's word that a payout whose signature expired was never made. For when the chain
 * cannot be asked any more, because MuxLedger was down for longer than it remembers.
 */
export const withdrawalUnpaid: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {}, despite: { multiple: true } }, [
    'tenant',
    'withdrawal-id',
  ]);
  const { reason, despite } = options;
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const withdrawal = await getWithdrawal(db, tenant.id, args['withdrawal-id']);
    const { rpc } = await connect('reconcile');
    const { spent } = await readNonce(rpc, tenant.account, withdrawal.nonce);
    if (spent && !(await spentBy(db, tenant.id, withdrawal.nonce))) {
      throw new UsageError(
        'the chain says that this payout was made, but its event was not read; use another RPC and rewind',
      );
    }
    const result = await db.tx((tx) =>
      declareUnpaid(tx, withdrawal, { actor: operator(), reason, despite }),
    );
    if (result === 'done') {
      return print(
        'its signature is written off; it will be paid, or cancel it with withdrawal fail',
      );
    }
    if (typeof result === 'object' && 'madeIn' in result) {
      throw new UsageError(wasMadeIn(result.madeIn));
    }
    if (typeof result === 'object' && 'spentIn' in result) {
      throw new UsageError(
        `its signature was used in event ${result.spentIn}, which is not explained; ` +
          `find out what it was, then add --despite ${result.spentIn}`,
      );
    }
    if (typeof result === 'object') {
      throw new UsageError(
        `event ${result.fits} took the same amount to the same place and is not explained; ` +
          `find out what it was, then add --despite ${result.fits}`,
      );
    }
    throw new UsageError(
      {
        no_attempt: `this payout is ${withdrawal.status} and has no signature out`,
        open: 'its signature has not expired, or ingestion has not got there yet',
        unproven: 'the books have not been found to match the chain since its signature expired',
      }[result],
    );
  });
};

export const keygen: Command = async (argv) => {
  parse(argv, {}, []);
  const keypair = Keypair.random();
  print({ public_key: keypair.publicKey(), secret_key: keypair.secret() });
};

/** The address behind an operator key reference. Signs once, to prove that it can. */
export const operatorShow: Command = async (argv) => {
  const { args } = parse(argv, {}, ['reference']);
  const show = async (db?: Database) => {
    const signer = await resolveSigner(
      args.reference,
      required(process.env, 'STELLAR_NETWORK_PASSPHRASE'),
      process.env,
      db,
    );
    await signer.sign(new Uint8Array(32));
    print({ public_key: StrKey.encodeEd25519PublicKey(await signer.publicKey()) });
  };
  // (Only a key made by onboarding is kept in the database.)
  if (args.reference.startsWith('sealed:')) await withDatabase(show);
  else await show();
};

/** An asset that was listed so many ledgers ago is new. (About an hour.) */
const NEW_LEDGERS = 720;

/** Checks that everything a deployment depends on is in place. */
export const doctor: Command = async (argv) => {
  parse(argv, {}, []);
  const config = loadConfig();
  const rpc = rpcFor(config);
  const { networkPassphrase } = config;
  let problems = 0;
  const report = async (name: string, check: () => Promise<string>) => {
    try {
      print(`  ok    ${name}: ${await check()}`);
    } catch (error) {
      problems += 1;
      print(`  FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const assert = (condition: boolean, message: string) => {
    if (!condition) throw new Error(message);
  };

  await report('rpc', async () => {
    const network = await rpc.getNetwork();
    assert(network.passphrase === networkPassphrase, `is on "${network.passphrase}"`);
    assert(network.protocolVersion >= 30, `protocol ${network.protocolVersion}, need 30`);
    const health = await rpc.getHealth();
    return `protocol ${network.protocolVersion}, ledger ${health.latestLedger}, keeps ${health.ledgerRetentionWindow} ledgers`;
  });
  if (!config.backfillRpcUrl) {
    print(
      '  note  backfill: BACKFILL_RPC_URL is not set; an outage longer than the RPC window will need it',
    );
  }

  for (const [one, other, names] of [
    [config.reconcileRpcUrl, config.rpcUrl, 'RECONCILE_RPC_URL and STELLAR_RPC_URL'],
    [
      config.reconcileBackfillRpcUrl,
      config.backfillRpcUrl,
      'RECONCILE_BACKFILL_RPC_URL and BACKFILL_RPC_URL',
    ],
  ]) {
    if (one && one === other) {
      print(`  note  ${names} are the same: whoever is wrong is asked whether they are`);
    }
  }
  if (config.reconcileRpcUrl && config.backfillRpcUrl && !config.reconcileBackfillRpcUrl) {
    print(
      '  note  reconcile backfill: RECONCILE_BACKFILL_RPC_URL is not set; events from before the window of RECONCILE_RPC_URL will have to be compared by hand',
    );
  }
  if (config.reconcileRpcUrl) {
    await report('reconcile rpc', async () => {
      const other = rpcFor(config, 'reconcile');
      const network = await other.getNetwork();
      assert(network.passphrase === networkPassphrase, `is on "${network.passphrase}"`);
      const [mine, theirs] = await Promise.all([rpc.getLatestLedger(), other.getLatestLedger()]);
      assert(Math.abs(mine - theirs) <= MAX_APART, `is at ledger ${theirs}, the other at ${mine}`);
      return `ledger ${theirs}`;
    });
  } else {
    print(
      '  note  reconcile rpc: RECONCILE_RPC_URL is not set; one RPC is believed about events and balances',
    );
  }

  if (config.submitter.kind === 'none') {
    print('  note  submitter: SUBMITTER is none; payouts are queued, not sent');
  }

  await withDatabase(async (db) => {
    await report('database', async () => {
      await pinNetwork(db, networkPassphrase);
      const { rows } = await db.query<{ name: string; all: boolean }>(
        'SELECT rolname AS name, rolsuper AS all FROM pg_roles WHERE rolname = current_user',
      );
      if (rows[0]?.all) {
        print(
          `  note  database: ${rows[0].name} may do anything; services need less (muxledger_app)`,
        );
      }
      const { rows: lineage } = await db.query<{ now: string; known: boolean }>(
        'SELECT current_lineage() AS now, lineage_is_known() AS known',
      );
      if (lineage[0]?.now.includes('unknown')) {
        print(
          '  note  database: does not say whether it was restored or promoted; see operations.md',
        );
      }
      if (!lineage[0]?.known) {
        print('  note  database: was restored or promoted since a payout last failed');
      }
      const { rows: prepared } = await db.query<{ most: string; n: string }>(
        `SELECT current_setting('max_prepared_transactions') AS most,
                (SELECT count(*) FROM pg_prepared_xacts WHERE database = current_database()) AS n`,
      );
      if (prepared[0] && prepared[0].most !== '0') {
        print(
          `  note  database: max_prepared_transactions is ${prepared[0].most}, and should be 0: what is ` +
            `prepared keeps its locks when whoever did it is gone (${prepared[0].n} at the moment)`,
        );
      }
      for (const { role, settings } of await roleSettings(db)) {
        print(
          `  note  database: ${role} is set to ${settings.join(', ')} when it connects; ` +
            'migrate takes that back, if it may',
        );
      }
      return 'reachable, pinned to this network';
    });
    for (const tenant of await listTenants(db).catch(() => [])) {
      if (!hasPool(tenant)) {
        // Its customers hold their own accounts: nothing of it is pooled, booked or paid out here.
        print(`tenant ${tenant.name} (no pooled account: its customers hold their own)`);
        continue;
      }
      print(`tenant ${tenant.name} (${tenant.account})`);
      await report('ingestion', async () => {
        const cursor = await getCursor(db, tenant.id, 'main');
        const { oldestLedger, latestLedger } = await rpc.getHealth();
        assert(
          cursor.ledgerSeq + 1 >= oldestLedger || config.backfillRpcUrl !== null,
          `at ledger ${cursor.ledgerSeq}, which has left the RPC window (${oldestLedger}); set BACKFILL_RPC_URL`,
        );
        return `${Math.max(0, latestLedger - cursor.ledgerSeq)} ledgers behind`;
      });
      await report('withdrawals', async () => {
        assert(!tenant.withdrawalsPausedAt, `paused: ${tenant.withdrawalsPausedReason}`);
        return 'not paused';
      });
      let operatorKey: Uint8Array | null = null;
      await report('operator key', async () => {
        assert(tenant.operatorKeyRef !== null, 'not configured');
        const signer = await resolveSigner(
          tenant.operatorKeyRef!,
          networkPassphrase,
          process.env,
          db,
        );
        operatorKey = await signer.publicKey();
        await signer.sign(new Uint8Array(32));
        return StrKey.encodeEd25519PublicKey(operatorKey);
      });
      const rules = await readContextRules(rpc, networkPassphrase, tenant.account).catch(() => []);
      await report('pooled account', async () => {
        const { frozen, guardians } = await readGuardians(rpc, networkPassphrase, tenant.account);
        assert(!frozen, 'frozen by a guardian; only the admins can act');
        const code = await readContractInstance(rpc, tenant.account);
        assert(code.exists, 'does not exist, or has been archived');
        const days = Math.floor(((code.liveUntilLedger ?? 0) - code.ledger) / 17_280);
        assert(
          days > 14,
          `its code and state are archived in about ${days} days; run account extend`,
        );
        return `not frozen, ${guardians.length} guardians, archived in no less than ${days} days`;
      });
      for (const asset of await listAssets(db, tenant.id)) {
        const { ledgerSeq } = await getCursor(db, tenant.id, 'main');
        const [last] = await latestReconciliations(db, tenant.id, asset.id);
        if (!last && ledgerSeq - asset.openingLedger < NEW_LEDGERS) {
          print(`  note  books of ${asset.code}: not compared with the chain yet; see reconcile`);
        } else {
          await report(`books of ${asset.code}`, async () => {
            const compared = await comparedThrough(db, asset);
            assert(last !== undefined, 'have never been compared with the chain; see reconcile');
            assert(last?.status !== 'mismatch', 'do not match the chain; see reconcile');
            assert(
              ledgerSeq - compared < 4_320,
              `events are compared with the chain only through ledger ${compared}; see reconcile`,
            );
            return `match the chain; events compared through ${ledgerSeq - compared} ledgers ago`;
          });
        }
        await report(`payout rule for ${asset.code}`, async () => {
          const found: string[] = [];
          let why = 'the account has none';
          for (const rule of rules.filter((r) => r.contract === asset.contract)) {
            const [signer] = rule.signers;
            if (
              signer?.kind !== 'external' ||
              operatorKey === null ||
              !Buffer.from(signer.publicKey).equals(Buffer.from(operatorKey))
            ) {
              why = 'its signer is not the operator key';
              continue;
            }
            for (const policy of rule.policies) {
              try {
                const status = await readPayoutStatus(rpc, networkPassphrase, {
                  policy: policy.address,
                  account: tenant.account,
                  ruleId: rule.id,
                });
                found.push(
                  `rule ${rule.id}, ${status.maxPerTransfer} per transfer, ${status.remainingInWindow} of ${status.maxPerWindow} left per ${status.windowSeconds}s`,
                );
              } catch (error) {
                if (!(error instanceof SimulationError)) throw error;
                why = 'no payout policy: the operator key is not limited';
              }
            }
          }
          assert(found.length > 0, why);
          return found.join('; ');
        });
      }
    }
  });
  if (problems > 0) process.exitCode = 1;
};
