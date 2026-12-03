#!/usr/bin/env node
import { assertMigrated, Database, LedgerError, pinNetwork } from '@muxledger/core';
import pino from 'pino';
import { parse, UsageError } from './args.js';
import * as account from './commands/account.js';
import * as onboarding from './commands/onboarding.js';
import * as ops from './commands/ops.js';
import type { Command } from './commands/shared.js';
import * as tenants from './commands/tenants.js';
import { ConfigError, loadConfig } from './config.js';
import { Metrics, serveMetrics } from './metrics.js';
import { OPTIONAL_SERVICES, runServices, SERVICES, type ServiceName } from './services.js';
import { signerPool } from './signers.js';

const HELP = `MuxLedger - virtual accounts for Stellar smart accounts

Run
  serve [--only api,ingestor,...]     run services (default: all but onboarding)
  serve --only onboarding             sign-in with a wallet and businesses for developers
  serve --only sign                   the signing page's service: accounts that customers hold
  migrate                             apply database migrations
  doctor                              check configuration, network, keys and limits

Set up a business
  tenant create --name N              one whose customers hold their own accounts
  tenant list
  tenant update <tenant> [--name N] [--operator-key REF] [--pause-on-alert on|off]
  asset add <tenant> <native|CODE:ISSUER> [--as-of LEDGER] [--despite-payouts yes]
  asset list|enable|disable ...
  asset correct-opening <tenant> <asset> --reason R
  key create <tenant> --name N --scopes read,write,withdraw [--expires-days D]
  key list <tenant> | key revoke <tenant> <key-id>
  webhook set <tenant> --url URL | webhook rotate <tenant>
  encryption rotate                   seal secrets again, with the first key that is configured

Pooled accounts: retired, and kept working for the businesses that have one
  tenant create --name N --account C.. [--operator-key REF] [--id ID --nonce-key HEX]
                                      make such a business again, after a database was lost
  operator show <reference>           address of an operator key, and proof that it signs
  account deploy --admin G.. --admin G.. --threshold 2 --operator G..
                 --payout ASSET=${account.DESCRIBE_LIMITS} [--guardian G..]
  account show <account>              who can move money, and whose code decides it
  account freeze <account> --key-env NAME   as a guardian: only admins can act from then on
  account extend <account> [--days 120]     keep its contracts from being archived

Operate
  verify [--against DIGEST]...        re-derive every balance; check that nothing was rewritten
  reconcile <tenant>                  compare books and chain now
  rewind <tenant> --to-ledger N --reason R
                                      read ledgers again, to book events an RPC left out
  adjust <tenant> --asset A --from F --to T --amount N --reason R [--key K] [--for EVENT_ID|nothing]
                                      correct the books (customer ID, fees or suspense); once per key
  outflows <tenant> [--limit N]       money that left without being a payout of ours
  event void <tenant> <event-id> --direction in|out --reason R [--unverified yes]
                                      undo an event that the chain does not have
  event void-all <tenant> --asset A --reason R [--yes yes]
                                      undo all that the chain does not have
  event reinstate <tenant> <event-id> --direction in|out --reason R [--unverified yes]
                                      take that back, if the chain has the event after all
  event reinstate-all <tenant> --asset A --reason R
                                      take back all that was undone and the chain has after all
  event settle <tenant> <event-id> --reason R [--unverified yes]
                                      book money that left as the payout that it was
  event losses <tenant>               what was lost, what of it nobody has borne, and who owes it
  event accept <tenant> --asset A --through-ledger N --reason R
                                      events were booked right, in ledgers that no RPC has any more
  customer restore <tenant> --ref R --address W.. [--id ID]
                                      bring back a customer that the database has lost
  withdrawals pause <tenant> --reason R
  withdrawals resume <tenant> --seen TIME [--despite-mismatch yes] [--despite-shortfall yes]
  withdrawal fail <tenant> <id> --reason R [--despite EVENT_ID]...
  withdrawal fail-all <tenant> --since TIME --reason R [--yes yes]
                                      cancel what is waiting and was asked for since then
  withdrawal unpaid <tenant> <id> --reason R [--despite EVENT_ID]...
                                      an expired signature was never used (when the chain has forgotten)

Admin operations (m-of-n, signed offline)
  admin build <${account.ADMIN_ACTIONS.join('|')}> ...
  admin show <intent-file>
  admin sign <intent-file> --key-env NAME [--yes yes]
  admin submit <intent-file>

  keygen                              a new ed25519 key pair

Onboarding (developers who sign in to the dashboard with a wallet)
  invite create --uses N --days D [--note T]   a code that lets N developers sign up
  invite list
  invite requests [--decided yes]     who asked for a code on the dashboard
  invite approve <request> [--days D] | invite decline <request> | invite forget <request>

Operator key references: aws-kms:<key>, vault:<mount>/<key>, local:<ENV_VAR>, sealed:<id>`;

const COMMANDS: Record<string, Command> = {
  serve,
  migrate: ops.migrate,
  doctor: ops.doctor,
  verify: ops.verify,
  reconcile: ops.reconcile,
  rewind: ops.rewind,
  adjust: ops.adjustBooks,
  outflows: ops.outflows,
  'event void': ops.eventVoid,
  'event void-all': ops.eventVoidAll,
  'event reinstate': ops.eventReinstate,
  'event reinstate-all': ops.eventReinstateAll,
  'event settle': ops.eventSettle,
  'event losses': ops.eventLosses,
  'event accept': ops.eventAccept,
  keygen: ops.keygen,
  'operator show': ops.operatorShow,
  'withdrawal fail': ops.withdrawalFail,
  'withdrawal fail-all': ops.withdrawalFailAll,
  'withdrawal unpaid': ops.withdrawalUnpaid,
  'withdrawals pause': tenants.withdrawalsPause,
  'withdrawals resume': tenants.withdrawalsResume,
  'tenant create': tenants.tenantCreate,
  'tenant list': tenants.tenantList,
  'tenant update': tenants.tenantUpdate,
  'customer restore': tenants.customerRestore,
  'asset add': tenants.assetAdd,
  'asset correct-opening': tenants.assetCorrectOpening,
  'asset list': tenants.assetList,
  'asset enable': tenants.assetEnable,
  'asset disable': tenants.assetDisable,
  'key create': tenants.keyCreate,
  'key list': tenants.keyList,
  'key revoke': tenants.keyRevoke,
  'webhook set': tenants.webhookSet,
  'webhook rotate': tenants.webhookRotate,
  'encryption rotate': tenants.encryptionRotate,
  'account deploy': account.accountDeploy,
  'account show': account.accountShow,
  'account freeze': account.accountFreeze,
  'account extend': account.accountExtend,
  'admin build': account.adminBuild,
  'admin show': account.adminShow,
  'admin sign': account.adminSign,
  'admin submit': account.adminSubmit,
  'invite create': onboarding.inviteCreate,
  'invite list': onboarding.inviteList,
  'invite requests': onboarding.inviteRequests,
  'invite approve': onboarding.inviteApprove,
  'invite decline': onboarding.inviteDecline,
  'invite forget': onboarding.inviteForget,
};

async function serve(argv: string[]): Promise<void> {
  const { options } = parse(argv, { only: { optional: true } }, []);
  const names = (options.only?.split(',') ?? [...SERVICES]) as ServiceName[];
  const known: readonly string[] = [...SERVICES, ...OPTIONAL_SERVICES];
  const unknown = names.filter((n) => !known.includes(n));
  if (unknown.length > 0) throw new UsageError(`unknown services: ${unknown.join(', ')}`);
  for (const alone of ['onboarding', 'sign'] as const) {
    if (names.includes(alone) && names.length > 1) {
      throw new UsageError(`${alone} runs alone, as its own database role: --only ${alone}`);
    }
  }

  const config = loadConfig();
  const logger = pino({
    level: config.logLevel,
    // Defence in depth: nothing should log these, and nothing can.
    redact: ['req.headers.authorization', '*.secret', '*.apiKey', '*.webhook_secret'],
  });
  const db = new Database({
    connectionString: config.databaseUrl,
    max: config.databasePoolSize,
    limits: true,
  });
  await assertMigrated(db, config.migrationsDir);
  await pinNetwork(db, config.networkPassphrase);

  const metrics = new Metrics(db, names);
  const metricsServer =
    config.metricsPort === null
      ? null
      : await serveMetrics(metrics, config.host, config.metricsPort);

  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      logger.info({ signal }, 'stopping');
      stop.abort();
      // A second signal, or a stuck shutdown, ends the process anyway.
      setTimeout(() => process.exit(1), 30_000).unref();
    });
  }
  try {
    await runServices(
      names,
      {
        config,
        db,
        logger,
        metrics,
        signerFor: signerPool(config.networkPassphrase, process.env, db),
      },
      stop.signal,
    );
  } finally {
    metricsServer?.close();
    await db.close();
  }
}

async function main(argv: string[]): Promise<void> {
  const [first, second] = argv;
  if (!first || first === 'help' || first === '--help' || first === '-h') {
    console.log(HELP);
    return;
  }
  const two = COMMANDS[`${first} ${second}`];
  const one = COMMANDS[first];
  if (two) return two(argv.slice(2));
  if (one) return one(argv.slice(1));
  throw new UsageError(`unknown command: ${[first, second].filter(Boolean).join(' ')}`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError || error instanceof ConfigError || error instanceof LedgerError) {
    console.error(`error: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
