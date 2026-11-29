import {
  correctOpening,
  createApiKey,
  createAsset,
  createTenant,
  getCursor,
  ledgerTotalAt,
  listApiKeys,
  listAssets,
  listTenants,
  pauseWithdrawals,
  pinNetwork,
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
  formatAsset,
  parseAsset,
  RpcClient,
  readContractInstance,
  readTokenBalance,
  SAC_DECIMALS,
} from '@muxledger/stellar';
import { checkWebhookUrl } from '@muxledger/webhooks';
import pino from 'pino';
import { parse, UsageError } from '../args.js';
import { headers, read, required } from '../config.js';
import type { RpcUse } from '../services.js';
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

export const tenantCreate: Command = async (argv) => {
  const { options } = parse(
    argv,
    { name: {}, account: {}, 'operator-key': { optional: true } },
    [],
  );
  const { rpc, networkPassphrase } = await connect();
  const { protocolVersion } = await rpc.getNetwork();
  if (protocolVersion < 30) {
    throw new UsageError(`W... addresses need Protocol 30; this network is on ${protocolVersion}`);
  }
  const instance = await readContractInstance(rpc, options.account);
  if (!instance.exists) throw new UsageError(`${options.account} does not exist on this network`);

  const startLedger = await rpc.getLatestLedger();
  await withDatabase(async (db) => {
    await pinNetwork(db, networkPassphrase);
    const tenant = await db.tx((tx) =>
      createTenant(tx, {
        name: options.name,
        account: options.account,
        startLedger,
        ...(options['operator-key'] && { operatorKeyRef: options['operator-key'] }),
      }),
    );
    print({ tenant_id: tenant.id, name: tenant.name, account: tenant.account });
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
  const { options, args } = parse(argv, { ref: {}, address: {} }, ['tenant']);
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
    const { customer, credited } = await db.tx((tx) =>
      restoreCustomer(tx, tenant.id, {
        externalRef: options.ref,
        address: options.address,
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

export const assetAdd: Command = async (argv) => {
  const { args } = parse(argv, {}, ['tenant', 'asset']);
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
    const tenant = await findTenant(db, args.tenant);
    const balance = await readTokenBalance(rpc, contract, tenant.account, networkPassphrase);
    const asset = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: tenant.id,
        contract,
        code: identity.code,
        issuer: identity.issuer,
        decimals: SAC_DECIMALS,
        openingBalance: balance.amount,
        openingLedger: balance.ledger,
        actor: operator(),
      }),
    );
    print({
      asset_id: asset.id,
      asset: formatAsset(identity),
      contract,
      opening_balance: balance.amount,
      opening_ledger: balance.ledger,
    });
  });
};

/** Corrects an opening balance that was wrong from the beginning. */
export const assetCorrectOpening: Command = async (argv) => {
  const { options, args } = parse(argv, { reason: {} }, ['tenant', 'asset']);
  const { rpc, networkPassphrase } = await connect('reconcile');
  await withDatabase(async (db) => {
    const tenant = await findTenant(db, args.tenant);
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
  checkWebhookUrl(options.url, { allowHttp: read(process.env, 'WEBHOOK_ALLOW_HTTP') === 'true' });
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
