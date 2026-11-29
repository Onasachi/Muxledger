import {
  adjust,
  audit,
  checkInvariants,
  declareUnpaid,
  failWithdrawal,
  getCursor,
  getWithdrawal,
  listAssets,
  listTenants,
  listUnexpectedOutflows,
  parseAmount,
  pinNetwork,
  rewindCursor,
  migrate as runMigrations,
} from '@muxledger/core';
import { Reconciler } from '@muxledger/reconciler';
import {
  readContextRules,
  readContractInstance,
  readGuardians,
  readPayoutStatus,
  SimulationError,
} from '@muxledger/stellar';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import pino from 'pino';
import { parse, UsageError } from '../args.js';
import { loadConfig, migrationsDir, read, required } from '../config.js';
import { rpcFor } from '../services.js';
import { resolveSigner } from '../signers.js';
import { type Command, findTenant, operator, print, withDatabase } from './shared.js';
import { chain } from './tenants.js';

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

/** Re-derives every balance from its entries. Exits with 1 if anything disagrees. */
export const verify: Command = async (argv) => {
  parse(argv, {}, []);
  await withDatabase(async (db) => {
    const violations = await checkInvariants(db);
    if (violations.length === 0) return print('ok: all ledger invariants hold');
    print(violations);
    process.exitCode = 1;
  });
};

/** Compares books and chain now. Exits with 1 on a mismatch. */
export const reconcile: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant']);
  // The one that the service asks. Another opinion would overrule it.
  const { rpc, networkPassphrase } = chain('reconcile');
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const reconciler = new Reconciler({
      db,
      rpc,
      networkPassphrase,
      logger: pino({ level: 'silent' }),
    });
    const results = await reconciler.reconcileTenant(tenant.id);
    print(results);
    if (results.some((r) => r.status !== 'ok')) process.exitCode = 1;
  });
};

/** Corrects the books with a new entry. */
export const adjustBooks: Command = async (argv) => {
  const { options, args } = parse(argv, { asset: {}, from: {}, to: {}, amount: {}, reason: {} }, [
    'tenant',
  ]);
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
    const { ledgerSeq } = await getCursor(db, tenant.id, 'main');
    const moved = await db.tx(async (tx) => {
      const ok = await rewindCursor(tx, tenant.id, toLedger);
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
    print({ from_ledger: ledgerSeq, to_ledger: toLedger });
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

/** Gives up on a payout that was never signed, releasing its hold. */
export const withdrawalFail: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {} }, ['tenant', 'withdrawal-id']);
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const id = args['withdrawal-id'];
    const withdrawal = await getWithdrawal(db, tenant.id, id);
    const failed = await db.tx(async (tx) => {
      const ok = await failWithdrawal(tx, id, { code: 'cancelled', message: options.reason });
      if (ok) {
        await audit(tx, tenant.id, {
          actor: operator(),
          action: 'withdrawal.cancelled',
          target: id,
          detail: { reason: options.reason },
        });
      }
      return ok;
    });
    if (!failed) {
      throw new UsageError(
        withdrawal.status === 'submitted'
          ? 'this payout is signed and can still happen; it will resolve when its signature expires'
          : `this payout is ${withdrawal.status}`,
      );
    }
    print('cancelled');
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
    const tenant = await findTenant(db, args.tenant);
    const withdrawal = await getWithdrawal(db, tenant.id, args['withdrawal-id']);
    const result = await db.tx((tx) =>
      declareUnpaid(tx, withdrawal, { actor: operator(), reason, despite }),
    );
    if (result === 'done') {
      return print(
        'its signature is written off; it will be paid, or cancel it with withdrawal fail',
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
  const signer = await resolveSigner(
    args.reference,
    required(process.env, 'STELLAR_NETWORK_PASSPHRASE'),
  );
  await signer.sign(new Uint8Array(32));
  print({ public_key: StrKey.encodeEd25519PublicKey(await signer.publicKey()) });
};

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

  if (config.submitter.kind === 'none') {
    print('  note  submitter: SUBMITTER is none; payouts are queued, not sent');
  }

  await withDatabase(async (db) => {
    await report('database', async () => {
      await pinNetwork(db, networkPassphrase);
      return 'reachable, pinned to this network';
    });
    for (const tenant of await listTenants(db).catch(() => [])) {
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
        const signer = await resolveSigner(tenant.operatorKeyRef!, networkPassphrase);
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
