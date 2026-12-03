/**
 * Soak test: many real deposits (and some payouts) under load, then zero mismatches.
 *
 *   pnpm soak                                   local network, 10000 deposits, 1000 customers
 *   DEPOSITS=500 CUSTOMERS=50 pnpm soak
 *
 *   RPC_URL=https://soroban-testnet.stellar.org FRIENDBOT_URL=https://friendbot.stellar.org \
 *   NETWORK_PASSPHRASE='Test SDF Network ; September 2015' SENDERS=20 pnpm soak
 */
import { readFileSync } from 'node:fs';
import {
  type Customer,
  checkInvariants,
  createApiKey,
  createAsset,
  createCustomer,
  createTenant,
  SecretBox,
  setWebhook,
} from '@muxledger/core';
import { MuxLedger } from '@muxledger/sdk';
import {
  assetContractId,
  type ContractCall,
  deployPooledAccount,
  deploySharedContracts,
  hostFunction,
  parseSimulation,
  RpcClient,
  readSequence,
  readTokenBalance,
  sendAndWait,
  sleep,
  transferCall,
  withHeadroom,
  withRetry,
} from '@muxledger/stellar';
import {
  Account,
  Asset,
  hash,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { createDatabase, createRoles } from '../helpers/db.js';
import { System } from '../helpers/system.js';

const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const DEPOSITS = Number(env('DEPOSITS', '10000'));
const CUSTOMERS = Number(env('CUSTOMERS', '1000'));
const SENDERS = Number(env('SENDERS', '80'));
const PAYOUTS = Number(env('PAYOUTS', '100'));
const RPC_URL = env('RPC_URL', 'http://localhost:8000/rpc');
const FRIENDBOT_URL = env('FRIENDBOT_URL', 'http://localhost:8000/friendbot');
const PASSPHRASE = env('NETWORK_PASSPHRASE', 'Standalone Network ; February 2017');
const DATABASE_URL = env(
  'TEST_DATABASE_URL',
  'postgres://muxledger:muxledger@localhost:54329/muxledger',
);

const rpc = new RpcClient({ url: RPC_URL });
const started = Date.now();
const log = (message: string) =>
  console.log(`[${((Date.now() - started) / 1_000).toFixed(0).padStart(4)}s] ${message}`);

const artifact = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`../../contracts/artifacts/muxledger_${name}.wasm`, import.meta.url)),
  );

async function fundRoot(): Promise<Keypair> {
  const root = Keypair.random();
  const response = await fetch(`${FRIENDBOT_URL}?addr=${root.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot: HTTP ${response.status}`);
  return root;
}

async function createAccounts(root: Keypair, n: number, balance: string): Promise<Keypair[]> {
  const accounts = Array.from({ length: n }, () => Keypair.random());
  for (let i = 0; i < n; i += 50) {
    const builder = new TransactionBuilder(
      new Account(root.publicKey(), await readSequence(rpc, root)),
      { fee: '10000', networkPassphrase: PASSPHRASE },
    );
    for (const a of accounts.slice(i, i + 50)) {
      builder.addOperation(
        Operation.createAccount({ destination: a.publicKey(), startingBalance: balance }),
      );
    }
    const tx = builder.setTimeout(60).build();
    tx.sign(root);
    const { hash: id } = await rpc.sendTransaction(tx.toXdr());
    while ((await rpc.getTransaction(id)).status === 'NOT_FOUND') await sleep(500);
  }
  return accounts;
}

/** Authorization by the account that pays for the transaction. */
function sourceAuth(call: ContractCall): xdr.SorobanAuthorizationEntry {
  const func = hostFunction(call);
  if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unreachable');
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        func.invokeContract,
      ),
      subInvocations: [],
    }),
  });
}

/** Sends deposits one after another from one account. */
async function depositor(
  source: Keypair,
  token: string,
  next: () => { customer: Customer; amount: bigint } | undefined,
  onDone: (customer: Customer, amount: bigint) => void,
): Promise<void> {
  let sequence = BigInt(await readSequence(rpc, source));
  let sorobanData: ReturnType<typeof withHeadroom> | undefined;
  for (let job = next(); job; job = next()) {
    const call = transferCall({
      token,
      from: source.publicKey(),
      to: job.customer.address,
      amount: job.amount,
    });
    const build = () =>
      new TransactionBuilder(new Account(source.publicKey(), sequence.toString()), {
        fee: '20000',
        networkPassphrase: PASSPHRASE,
        ...(sorobanData && { sorobanData }),
      })
        .addOperation(
          Operation.invokeHostFunction({ func: hostFunction(call), auth: [sourceAuth(call)] }),
        )
        .setTimeout(60)
        .build();
    // The footprint does not depend on the customer: the ID is not part of the state.
    // All senders ask at once, which is more than a node's simulation queue holds.
    sorobanData ??= withHeadroom(
      parseSimulation(
        await withRetry(() => rpc.simulateTransaction(build().toXdr()), { attempts: 20 }),
      ),
    );
    const tx = build();
    tx.sign(source);
    const id = Buffer.from(tx.hash()).toString('hex');

    let sent = await rpc.sendTransaction(tx.toXdr());
    while (sent.status === 'TRY_AGAIN_LATER') {
      await sleep(500);
      sent = await rpc.sendTransaction(tx.toXdr());
    }
    if (sent.status === 'ERROR') {
      const why = xdr.TransactionResult.fromXdr(sent.errorResultXdr!, 'base64').result.type;
      throw new Error(`deposit refused: ${why}`);
    }
    const deadline = Date.now() + 75_000;
    let result = await rpc.getTransaction(id);
    while (result.status === 'NOT_FOUND' && Date.now() < deadline) {
      await sleep(400);
      result = await rpc.getTransaction(id);
    }
    if (result.status === 'SUCCESS') onDone(job.customer, job.amount);
    else throw new Error(`deposit ${id} ${result.status}`);
    sequence = BigInt(await readSequence(rpc, source));
  }
}

async function main() {
  log(`${DEPOSITS} deposits, ${CUSTOMERS} customers, ${SENDERS} senders, ${PAYOUTS} payouts`);
  const network = await rpc.getNetwork();
  if (network.passphrase !== PASSPHRASE) throw new Error(`RPC is on ${network.passphrase}`);

  const root = await fundRoot();
  const [senders, feeSources, recipients] = [
    await createAccounts(root, SENDERS, '60'),
    await createAccounts(root, 10, '60'),
    await createAccounts(root, Math.max(1, Math.min(20, PAYOUTS)), '2'),
  ];
  const token = assetContractId({ code: 'XLM', issuer: null }, PASSPHRASE);
  const ctx = { rpc, networkPassphrase: PASSPHRASE, source: root };
  await sendAndWait({
    ...ctx,
    operation: Operation.createStellarAssetContract({ asset: Asset.native() }),
  }).catch(() => {}); // already there
  const wasm = {
    pooledAccount: artifact('pooled_account'),
    payoutPolicy: artifact('payout_policy'),
    thresholdPolicy: artifact('threshold_policy'),
    ed25519Verifier: artifact('ed25519_verifier'),
    webAuthnVerifier: artifact('webauthn_verifier'),
    feeForwarder: artifact('fee_forwarder'),
  };
  const shared = await deploySharedContracts(ctx, wasm);
  const operator = Keypair.random();
  const pool = await deployPooledAccount(ctx, wasm, shared, {
    admins: [Keypair.random().rawPublicKey()],
    adminThreshold: 1,
    operator: operator.rawPublicKey(),
    guardians: [],
    salt: hash(operator.publicKey()),
    payouts: [
      {
        token,
        limits: {
          maxPerTransfer: 10n ** 12n,
          maxPerWindow: 10n ** 15n,
          windowSeconds: 86_400n,
          allowedDestinations: [],
        },
      },
    ],
  });
  log(`pool ${pool.account}`);

  await createRoles(DATABASE_URL);
  const { db, url, drop } = await createDatabase(DATABASE_URL);
  const system = await System.attach({
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    db,
    drop,
    databaseUrl: url,
    feeSources: feeSources.map((k) => k.secret()),
  });
  try {
    const startLedger = await rpc.getLatestLedger();
    const { tenant } = await db.tx(async (tx) => {
      const t = await createTenant(tx, {
        name: 'Soak',
        account: pool.account,
        operatorKeyRef: 'test',
        startLedger,
      });
      const asset = await createAsset(tx, {
        tenantId: t.id,
        contract: token,
        code: 'XLM',
        issuer: null,
        decimals: 7,
        openingBalance: 0n,
        openingLedger: startLedger,
      });
      return { tenant: t, asset };
    });
    system.useSigner(pool.account, operator.secret());
    const receiver = await system.receiver();
    receiver.secret = await setWebhook(db, new SecretBox(system.config.encryptionKey!), tenant.id, {
      url: receiver.url,
    });
    const { key } = await createApiKey(db, {
      tenantId: tenant.id,
      name: 'soak',
      scopes: ['read', 'write', 'withdraw'],
    });
    const mux = new MuxLedger({ baseUrl: system.apiUrl, apiKey: key });

    const customers: Customer[] = [];
    for (let i = 0; i < CUSTOMERS; i++) {
      customers.push(await db.tx((tx) => createCustomer(tx, tenant.id, `soak_${i}`)));
    }
    log(`${customers.length} customers`);
    system.start();

    const expected = new Map<string, bigint>(customers.map((c) => [c.id, 0n]));
    let issued = 0;
    let confirmed = 0;
    const next = () => {
      if (issued >= DEPOSITS) return undefined;
      const customer = customers[issued % customers.length]!;
      issued += 1;
      return { customer, amount: BigInt(1_000 + (issued % 9_000)) };
    };
    const onDone = (customer: Customer, amount: bigint) => {
      expected.set(customer.id, expected.get(customer.id)! + amount);
      confirmed += 1;
      if (confirmed % 1_000 === 0) log(`${confirmed} deposits on-chain`);
    };
    const sending = Promise.all(senders.map((s) => depositor(s, token, next, onDone)));

    // Payouts run against deposits that are still arriving.
    const payouts: string[] = [];
    const paying = (async () => {
      while (payouts.length < PAYOUTS) {
        const customer = customers[payouts.length % customers.length]!;
        const [balance] = await mux.customers.balances(customer.id);
        if (!balance || BigInt(balance.available) < 100n) {
          await sleep(500);
          continue;
        }
        const w = await mux.withdrawals.create({
          customer_id: customer.id,
          asset: 'XLM',
          amount: 100n,
          destination: recipients[payouts.length % recipients.length]!.publicKey(),
        });
        payouts.push(w.withdrawal_id);
        expected.set(customer.id, expected.get(customer.id)! - 100n);
      }
    })();

    await sending;
    const sentAt = Date.now();
    log(`all deposits on-chain: ${confirmed} of ${DEPOSITS}`);
    await paying;
    for (const id of payouts) {
      const w = await mux.withdrawals.waitFor(id, { pollMs: 500 });
      if (w.status !== 'confirmed') throw new Error(`payout ${id}: ${JSON.stringify(w.error)}`);
    }
    log(`${payouts.length} payouts confirmed`);

    // Ingestion is live, so there should be nothing left to wait for.
    const target = await rpc.getLatestLedger();
    while ((await mux.status()).ingestion.ledger < target) await sleep(250);
    log(`caught up ${((Date.now() - sentAt) / 1_000).toFixed(1)}s after the last deposit`);

    let wrong = 0;
    const { rows } = await db.query<{ customer_id: string; balance: string }>(
      `SELECT customer_id, balance FROM ledger_accounts WHERE kind = 'customer' AND tenant_id = $1`,
      [tenant.id],
    );
    const actual = new Map(rows.map((r) => [r.customer_id, BigInt(r.balance)]));
    for (const [id, amount] of expected) if ((actual.get(id) ?? 0n) !== amount) wrong += 1;

    const { rows: latency } = await db.query<{ p50: string; p99: string; max: string }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY s)::numeric(10,2) AS p50,
              percentile_cont(0.99) WITHIN GROUP (ORDER BY s)::numeric(10,2) AS p99,
              max(s)::numeric(10,2) AS max
         FROM (SELECT EXTRACT(EPOCH FROM created_at - closed_at) AS s FROM chain_events
                WHERE tenant_id = $1 AND direction = 'in') x`,
      [tenant.id],
    );
    const { rows: timeline } = await db.query<{ t: string; n: string; p50: string; max: string }>(
      `WITH e AS (
         SELECT floor(EXTRACT(EPOCH FROM closed_at - min(closed_at) OVER ()) / 10) * 10 AS t,
                EXTRACT(EPOCH FROM created_at - closed_at) AS s
           FROM chain_events WHERE tenant_id = $1 AND direction = 'in')
       SELECT t, count(*) AS n,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY s)::numeric(10,2) AS p50,
              max(s)::numeric(10,2) AS max
         FROM e GROUP BY t ORDER BY t`,
      [tenant.id],
    );
    for (const r of timeline) log(`  t+${r.t}s: ${r.n} deposits, p50 ${r.p50}s, max ${r.max}s`);
    const onChain = await readTokenBalance(rpc, token, pool.account, PASSPHRASE);
    await mux.reconciliation.run();
    await sleep(6_000);
    const reconciliation = await mux.reconciliation.latest();
    const violations = await checkInvariants(db);
    while ((await mux.status()).open.webhooks > 0) await sleep(500);
    const credited = receiver.events.filter((e) => e.type === 'deposit.credited').length;

    const report = {
      deposits_on_chain: confirmed,
      customers_with_wrong_balance: wrong,
      payouts_confirmed: payouts.length,
      pool_on_chain: onChain.amount.toString(),
      reconciliation: reconciliation.data.map((d) => ({
        status: d.status,
        difference: d.difference,
      })),
      ledger_invariant_violations: violations.length,
      deposit_webhooks_delivered: credited,
      webhooks_with_bad_signature: receiver.invalid.length,
      seconds_from_ledger_close_to_credit: latency[0],
      deposits_per_second: (confirmed / ((sentAt - started) / 1_000)).toFixed(1),
    };
    console.log(JSON.stringify(report, null, 2));
    const ok =
      confirmed === DEPOSITS &&
      wrong === 0 &&
      violations.length === 0 &&
      credited === confirmed &&
      receiver.invalid.length === 0 &&
      reconciliation.status === 'ok';
    log(ok ? 'PASS: zero mismatches' : 'FAIL');
    if (!ok) process.exitCode = 1;
  } finally {
    await system.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
