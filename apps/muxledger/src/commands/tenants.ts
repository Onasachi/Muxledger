import {
  correctOpening,
  createApiKey,
  createAsset,
  createTenant,
  getCursor,
  hasPool,
  ledgerTotalAt,
  listApiKeys,
  listAssets,
  listTenants,
  nonceKeyOf,
  pauseWithdrawals,
  pinNetwork,
  pooled,
  resealWebhookSecrets,
  resolveAsset,
  restoreCustomer,
  resumeWithdrawals,
  revokeApiKey,
  SCOPES,
  type Scope,
  SecretBox,
  setAssetEnabled,
  setWebhook,
  updateTenant,
} from '@muxledger/core';
import { Reconciler } from '@muxledger/reconciler';
import {
  assetContractId,
  type ContractEvent,
  decodeTokenEvent,
  eventsBetween,
  formatAsset,
  LedgerMetaSource,
  parseAsset,
  RpcClient,
  RpcEventSource,
  readContractInstance,
  readTokenBalance,
  SAC_DECIMALS,
} from '@muxledger/stellar';
import { checkWebhookUrl } from '@muxledger/webhooks';
import pino from 'pino';
import { parse, UsageError } from '../args.js';
import { flag, headers, read, required } from '../config.js';
import { archiveOf, type RpcUse } from '../services.js';
import { type Command, findTenant, operator, print, withDatabase } from './shared.js';

export function chain(use: RpcUse = 'live') {
  const env = process.env;
  const own = read(env, `${PREFIX[use]}_RPC_URL`) !== undefined ? PREFIX[use] : 'STELLAR';
  return {
    rpc: new RpcClient({
      url: required(env, `${own}_RPC_URL`),
      headers: headers(env, `${own}_RPC_HEADERS`),
    }),
    networkPassphrase: required(env, 'STELLAR_NETWORK_PASSPHRASE'),
  };
}

const PREFIX: Record<RpcUse, string> = {
  live: 'STELLAR',
  reconcile: 'RECONCILE',
  backfill: 'BACKFILL',
  reconcileBackfill: 'RECONCILE_BACKFILL',
};

/** Before taking an RPC's word for what did not happen: on another network, nothing did. */
export async function connect(use: RpcUse = 'live') {
  const { rpc, networkPassphrase } = chain(use);
  const { passphrase } = await rpc.getNetwork();
  if (passphrase !== networkPassphrase) {
    throw new UsageError(`the ${use} RPC is on "${passphrase}", not "${networkPassphrase}"`);
  }
  return { rpc, networkPassphrase };
}

export const archiveUse = () =>
  archiveOf({
    reconcile: read(process.env, 'RECONCILE_RPC_URL'),
    backfill: read(process.env, 'BACKFILL_RPC_URL'),
    reconcileBackfill: read(process.env, 'RECONCILE_BACKFILL_RPC_URL'),
  });

/** Where the reconciler looks for what its RPC has no more. */
export async function archiveSource(): Promise<LedgerMetaSource | null> {
  const use = archiveUse();
  return use && new LedgerMetaSource({ rpc: (await connect(use)).rpc });
}

export const tenantCreate: Command = async (argv) => {
  const { options } = parse(
    argv,
    {
      name: {},
      account: { optional: true },
      'operator-key': { optional: true },
      'nonce-key': { optional: true },
      id: { optional: true },
    },
    [],
  );
  const given = options['nonce-key'];
  if (given !== undefined && !/^[0-9a-f]{64}$/.test(given)) {
    throw new UsageError('--nonce-key must be 64 hex digits, as tenant create has printed them');
  }
  // Without a pooled account, its customers hold their own (docs/self-custody.md). With one, it is a
  // business that had one before they were retired, made again: after a database was lost, say.
  const account = options.account ?? null;
  if (account === null && options['operator-key']) {
    throw new UsageError('--operator-key pays out of a pooled account: give its --account');
  }
  const { rpc, networkPassphrase } = await connect();
  if (account !== null) {
    const { protocolVersion } = await rpc.getNetwork();
    if (protocolVersion < 30) {
      throw new UsageError(
        `W... addresses need Protocol 30; this network is on ${protocolVersion}`,
      );
    }
    const instance = await readContractInstance(rpc, account);
    if (!instance.exists) throw new UsageError(`${account} does not exist on this network`);
  }

  const startLedger = await rpc.getLatestLedger();
  await withDatabase(async (db) => {
    await pinNetwork(db, networkPassphrase);
    const tenant = await db.tx((tx) =>
      createTenant(tx, {
        name: options.name,
        account,
        startLedger,
        actor: operator(),
        ...(options['operator-key'] && { operatorKeyRef: options['operator-key'] }),
        ...(given && { nonceKey: Buffer.from(given, 'hex') }),
        ...(options.id && { id: options.id.toLowerCase() }),
      }),
    );
    if (!hasPool(tenant)) {
      print({
        tenant_id: tenant.id,
        name: tenant.name,
        account: null,
        note: 'its customers hold their own accounts: see docs/self-custody.md',
      });
      return;
    }
    print({
      tenant_id: tenant.id,
      name: tenant.name,
      account: tenant.account,
      nonce_key: (await nonceKeyOf(db, tenant.id)).key.toString('hex'),
      note:
        'keep the ID and the nonce key until there is a backup with this business in it: without ' +
        'them, a database that has lost the business cannot recognise its payouts, and what it ' +
        'reports again has other names',
    });
  });
};

export const tenantList: Command = async (argv) => {
  parse(argv, {}, []);
  await withDatabase(async (db) =>
    print(
      (await listTenants(db)).map((t) => ({
        tenant_id: t.id,
        name: t.name,
        account: t.account,
        operator_key: t.operatorKeyRef,
        webhook_url: t.webhookUrl,
        withdrawals_paused: t.withdrawalsPausedReason,
      })),
    ),
  );
};

export const tenantUpdate: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    {
      name: { optional: true },
      'operator-key': { optional: true },
      'pause-on-alert': { optional: true },
    },
    ['tenant'],
  );
  const pause = options['pause-on-alert'];
  if (pause !== undefined && pause !== 'on' && pause !== 'off') {
    throw new UsageError('--pause-on-alert must be on or off');
  }
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    await updateTenant(
      db,
      tenant.id,
      {
        ...(options.name && { name: options.name }),
        ...(options['operator-key'] && { operatorKeyRef: options['operator-key'] }),
        ...(pause && { pauseOnAlert: pause === 'on' }),
      },
      operator(),
    );
    print('updated');
  });
};

/** Brings back a customer that the database has lost, with the address they had. */
export const customerRestore: Command = async (argv) => {
  const { options, args } = parse(argv, { ref: {}, address: {}, id: { optional: true } }, [
    'tenant',
  ]);
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const { customer, credited } = await db.tx((tx) =>
      restoreCustomer(tx, tenant.id, {
        externalRef: options.ref,
        address: options.address,
        ...(options.id && { id: options.id.toLowerCase() }),
        actor: operator(),
      }),
    );
    print({
      customer_id: customer.id,
      external_ref: customer.externalRef,
      address_w: customer.address,
      credited: credited.map((d) => ({ asset: d.asset, amount: d.amount, tx_hash: d.txHash })),
    });
  });
};

/**
 * Lists a token. For a business whose customers hold their own accounts, that is all: they hold it
 * there. For one with a pooled account, what the pool holds of it is the opening balance, and what
 * happened before that is not read. If it has paid it out before, that may be what this database
 * has lost: then it has to be listed as of an earlier ledger, and what happened since is read.
 */
export const assetAdd: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    { 'as-of': { optional: true }, 'despite-payouts': { default: 'no' } },
    ['tenant', 'asset'],
  );
  const asOf = options['as-of'] === undefined ? null : Number(options['as-of']);
  if (asOf !== null && (!Number.isSafeInteger(asOf) || asOf < 1)) {
    throw new UsageError('--as-of must be a ledger number');
  }
  // What the pool holds already comes from where it will be compared with.
  const { rpc, networkPassphrase } = await connect('reconcile');
  const identity = parseAsset(args.asset);
  // Derived, not asked for: nothing but this asset's SAC can live at this address.
  const contract = assetContractId(identity, networkPassphrase);
  const instance = await readContractInstance(rpc, contract);
  if (!instance.isStellarAsset) {
    throw new UsageError(
      `the Stellar Asset Contract of ${formatAsset(identity)} (${contract}) is not deployed`,
    );
  }
  await withDatabase(async (db) => {
    await pinNetwork(db, networkPassphrase);
    const found = await findTenant(db, args.tenant);
    if (!hasPool(found)) {
      if (asOf !== null || options['despite-payouts'] !== 'no') {
        throw new UsageError('--as-of and --despite-payouts are of a pooled account: it has none');
      }
      const ledger = await rpc.getLatestLedger();
      const asset = await db.tx((tx) =>
        createAsset(tx, {
          tenantId: found.id,
          contract,
          code: identity.code,
          issuer: identity.issuer,
          decimals: SAC_DECIMALS,
          openingBalance: 0n,
          openingLedger: ledger,
          actor: operator(),
        }),
      );
      return print({ asset_id: asset.id, asset: formatAsset(identity), contract });
    }
    const tenant = found;
    const balance = await readTokenBalance(rpc, contract, tenant.account, networkPassphrase);
    const before = await movementsBefore(rpc, tenant.account, contract, {
      after: asOf,
      through: balance.ledger,
    });
    if (options['despite-payouts'] !== 'yes' && !(await nonceKeyOf(db, tenant.id)).given) {
      // Whoever asks for one of these again is paid again: nothing here knows what it was called.
      const earlier = before.out.filter((e) => e.closedAt < tenant.createdAt);
      const lost = await lastPayout({ ...before, out: earlier }, tenant.account);
      if (asOf !== null && lost) {
        throw new UsageError(
          `this pool has paid ${formatAsset(identity)} out before this business was created, last ` +
            `in ledger ${lost.ledger}, in ${lost.txHash}. If that was this business, in a database ` +
            'that has lost it: create it with the --nonce-key that it had. If that is lost as well, ' +
            'and it will use other idempotency keys from now on, or if the pool was used for ' +
            'something else: --despite-payouts yes',
        );
      }
    }
    if (asOf === null && options['despite-payouts'] !== 'yes') {
      const last = await lastPayout(before, tenant.account);
      if (last) {
        throw new UsageError(
          `this pool has paid ${formatAsset(identity)} out before, last in ledger ${last.ledger}, ` +
            `in ${last.txHash}. If this database was restored and has lost that: --as-of <a ledger ` +
            'before what it has lost>, and what was paid since then is known. If the pool was used ' +
            'for something else before: --despite-payouts yes',
        );
      }
    }
    if (asOf !== null) await assertReadable(asOf);
    const opening =
      asOf === null
        ? { amount: balance.amount, ledger: balance.ledger }
        : { amount: balance.amount - before.net, ledger: asOf };
    if (opening.amount < 0n) {
      throw new UsageError(`the pool cannot have held ${opening.amount} in ledger ${asOf}`);
    }
    const asset = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: tenant.id,
        contract,
        code: identity.code,
        issuer: identity.issuer,
        decimals: SAC_DECIMALS,
        openingBalance: opening.amount,
        openingLedger: opening.ledger,
        actor: operator(),
      }),
    );
    print({
      asset_id: asset.id,
      asset: formatAsset(identity),
      contract,
      opening_balance: opening.amount,
      opening_ledger: opening.ledger,
    });
  });
};

interface Before {
  source: (ledger: number) => RpcEventSource | LedgerMetaSource;
  /** What left the pool, the last one first. */
  out: ContractEvent[];
  net: bigint;
}

/** What happened to a token of the pool in ledgers that can be read. */
async function movementsBefore(
  rpc: RpcClient,
  account: string,
  token: string,
  range: { after: number | null; through: number },
): Promise<Before> {
  const { oldestLedger } = await rpc.getHealth();
  const live = new RpcEventSource({ rpc });
  const { through } = range;
  // (A little later than what it is about to forget.)
  const after = range.after ?? Math.min(oldestLedger + 20, through);
  if (range.after !== null && after >= through) {
    throw new UsageError(`the chain is at ledger ${through}`);
  }
  const events: ContractEvent[] = [];
  let reached = after;
  const archive = after + 1 < oldestLedger ? await archiveSource() : null;
  if (after + 1 < oldestLedger) {
    if (!archive) {
      throw new UsageError(
        `RECONCILE_RPC_URL has ledgers from ${oldestLedger}; set RECONCILE_BACKFILL_RPC_URL`,
      );
    }
    reached = Math.min(through, oldestLedger + 10);
    events.push(...(await eventsBetween(archive, account, token, { after, through: reached })));
  }
  if (reached < through) {
    events.push(...(await eventsBetween(live, account, token, { after: reached, through })));
  }
  let net = 0n;
  const out: ContractEvent[] = [];
  for (const event of events) {
    const decoded = decodeTokenEvent(event.topics, event.data);
    if (!decoded.ok) throw new UsageError(`event ${event.id} cannot be read`);
    const { from, to, amount } = decoded.event;
    if (to === account) net += amount;
    if (from !== account) continue;
    net -= amount;
    out.unshift(event);
  }
  return { source: (ledger) => (ledger < oldestLedger && archive ? archive : live), out, net };
}

/** The last outflow that took a signature, or may have. */
async function lastPayout(before: Before, account: string): Promise<ContractEvent | null> {
  for (const event of before.out) {
    const nonces = await before
      .source(event.ledger)
      .spentNonces(event.txHash, event.ledger, account)
      .catch(() => null);
    if (nonces === null || nonces.length > 0) return event;
  }
  return null;
}

/** Ingestion goes back there. */
async function assertReadable(ledger: number): Promise<void> {
  const { oldestLedger } = await (await connect()).rpc.getHealth();
  if (ledger + 1 < oldestLedger && !read(process.env, 'BACKFILL_RPC_URL')) {
    throw new UsageError(
      `the RPC only has ledgers from ${oldestLedger}; set BACKFILL_RPC_URL to read earlier ones`,
    );
  }
}

/** Corrects an opening balance that was wrong from the beginning. */
export const assetCorrectOpening: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {} }, ['tenant', 'asset']);
  const { rpc, networkPassphrase } = await connect('reconcile');
  await withDatabase(async (db) => {
    const tenant = pooled(await findTenant(db, args.tenant));
    const asset = await resolveAsset(db, tenant.id, args.asset);
    // Compares the events as well. If they are right and the total is not, it never was.
    const reconciler = new Reconciler({
      db,
      rpc,
      networkPassphrase,
      logger: pino({ level: 'silent' }),
    });
    const now = await reconciler.reconcileAsset(asset);
    if (now.status === 'ok') return print('the books match the chain; nothing to correct');
    if (now.status !== 'mismatch') {
      throw new UsageError(`cannot compare with the chain at the moment: ${now.status}`);
    }
    if (now.difference === 0n || now.detail['events'] || now.detail['errors']) {
      throw new UsageError('it is not the opening balance that is wrong; see reconcile');
    }
    // Two opinions, if there are two to be had.
    const other = await connect('live');
    const balance = await readTokenBalance(
      other.rpc,
      asset.contract,
      tenant.account,
      networkPassphrase,
    );
    const { ledgerSeq } = await getCursor(db, tenant.id, 'main');
    if (ledgerSeq < balance.ledger) {
      throw new UsageError(`ingestion is at ledger ${ledgerSeq}, not at ${balance.ledger} yet`);
    }
    const total = await ledgerTotalAt(db, tenant.id, asset.id, balance.ledger);
    if (balance.amount - total !== now.difference) {
      throw new UsageError(
        `the RPCs do not agree: ${now.difference} and ${balance.amount - total}`,
      );
    }
    const correctedBy = await db.tx((tx) =>
      correctOpening(tx, asset, {
        onChain: now.onChain,
        ledgerSeq: now.ledgerSeq,
        reason: options.reason,
        actor: operator(),
      }),
    );
    print({ asset: asset.code, corrected_by: correctedBy });
  });
};

export const assetList: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant']);
  await withDatabase(async (db) =>
    print(await listAssets(db, (await findTenant(db, args.tenant)).id)),
  );
};

const setEnabled =
  (enabled: boolean): Command =>
  async (argv) => {
    const { args } = parse(argv, {}, ['tenant', 'asset']);
    await withDatabase(async (db) => {
      const tenant = await findTenant(db, args.tenant);
      const asset = await resolveAsset(db, tenant.id, args.asset);
      await setAssetEnabled(db, tenant.id, asset.id, enabled, operator());
      print(enabled ? 'enabled' : 'disabled');
    });
  };
export const assetEnable = setEnabled(true);
export const assetDisable = setEnabled(false);

export const keyCreate: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    { name: {}, scopes: { default: 'read' }, 'expires-days': { optional: true } },
    ['tenant'],
  );
  const days = options['expires-days'];
  if (days !== undefined && !(Number(days) > 0)) {
    throw new UsageError('--expires-days must be a positive number');
  }
  const scopes = options.scopes.split(',').map((s) => s.trim());
  const unknown = scopes.filter((s) => !SCOPES.includes(s as Scope));
  if (unknown.length > 0) throw new UsageError(`unknown scopes: ${unknown.join(', ')}`);
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const created = await createApiKey(db, {
      tenantId: tenant.id,
      name: options.name,
      scopes: scopes as Scope[],
      expiresAt: days === undefined ? null : new Date(Date.now() + Number(days) * 86_400_000),
      actor: operator(),
    });
    print({ key_id: created.id, api_key: created.key, note: 'shown once; store it now' });
  });
};

export const keyList: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant']);
  await withDatabase(async (db) =>
    print(await listApiKeys(db, (await findTenant(db, args.tenant)).id)),
  );
};

export const keyRevoke: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant', 'key-id']);
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const revoked = await revokeApiKey(db, tenant.id, args['key-id'], operator());
    if (!revoked) throw new UsageError('no such active key');
    print('revoked');
  });
};

export const webhookSet: Command = async (argv) => {
  const { options, args } = parse(argv, { url: {}, 'overlap-hours': { default: '24' } }, [
    'tenant',
  ]);
  checkWebhookUrl(options.url, {
    allowHttp: read(process.env, 'WEBHOOK_ALLOW_HTTP') === 'true',
    allowPrivate: flag(process.env, 'WEBHOOK_ALLOW_PRIVATE_NETWORKS', true),
  });
  await issueSecret(args.tenant, options.url, Number(options['overlap-hours']));
};

export const webhookRotate: Command = async (argv) => {
  const { options, args } = parse(argv, { 'overlap-hours': { default: '24' } }, ['tenant']);
  await issueSecret(args.tenant, undefined, Number(options['overlap-hours']));
};

/**
 * For changing MUXLEDGER_ENCRYPTION_KEY: put the new key in front of the old one, separated
 * by a comma, everywhere; run this; take the old one out.
 */
export const encryptionRotate: Command = async (argv) => {
  parse(argv, {}, []);
  const box = new SecretBox(required(process.env, 'MUXLEDGER_ENCRYPTION_KEY'));
  await withDatabase(async (db) => {
    print(`sealed the secrets of ${await db.tx((tx) => resealWebhookSecrets(tx, box))} businesses`);
  });
};

async function issueSecret(ref: string, url: string | undefined, overlapHours: number) {
  const box = new SecretBox(required(process.env, 'MUXLEDGER_ENCRYPTION_KEY'));
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, ref);
    const secret = await setWebhook(db, box, tenant.id, {
      overlapHours,
      actor: operator(),
      ...(url !== undefined && { url }),
    });
    print({ webhook_secret: secret, note: 'shown once; store it now' });
  });
}

export const withdrawalsPause: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {} }, ['tenant']);
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    await db.tx((tx) => pauseWithdrawals(tx, tenant.id, options.reason, operator()));
    print('paused');
  });
};

export const withdrawalsResume: Command = async (argv) => {
  const { options, args } = parse(
    argv,
    {
      seen: { optional: true },
      'despite-mismatch': { default: 'no' },
      'despite-shortfall': { default: 'no' },
    },
    ['tenant'],
  );
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    if (!tenant.withdrawalsPausedAt) return print('not paused');
    const since = tenant.withdrawalsPausedAt.toISOString();
    if (!options.seen) {
      // Whoever starts payouts again should know why they were stopped, and all of it.
      throw new UsageError(
        `paused since ${since}: ${tenant.withdrawalsPausedReason}\n` +
          `If that has been looked into: --seen ${since}`,
      );
    }
    const seen = new Date(options.seen);
    if (Number.isNaN(seen.getTime())) throw new UsageError('--seen must be a time');
    await db.tx((tx) =>
      resumeWithdrawals(tx, tenant.id, operator(), seen, {
        despiteMismatch: options['despite-mismatch'] === 'yes',
        despiteShortfall: options['despite-shortfall'] === 'yes',
      }),
    );
    print('resumed');
  });
};
