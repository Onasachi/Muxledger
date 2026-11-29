/**
 * A complete MuxLedger on a local network, with something to look at.
 *
 *   pnpm dev:up      Postgres and a local Stellar network
 *   pnpm demo        this; stays running
 */
import { Database, migrate, pinNetwork } from '@muxledger/core';
import { sleep } from '@muxledger/stellar';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { Chain } from '../helpers/chain.js';
import { createRoles, MIGRATIONS } from '../helpers/db.js';
import { System } from '../helpers/system.js';

const RPC_URL = process.env['TEST_RPC_URL'] ?? 'http://localhost:8000/rpc';
const PASSPHRASE = 'Standalone Network ; February 2017';
const SERVER =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://muxledger:muxledger@localhost:54329/muxledger';
const PORT = Number(process.env['DEMO_PORT'] ?? 8090);

async function freshDatabase(): Promise<{ db: Database; url: string }> {
  await createRoles(SERVER);
  const admin = new pg.Client({ connectionString: SERVER });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS muxledger_demo WITH (FORCE)');
  await admin.query('CREATE DATABASE muxledger_demo');
  await admin.end();
  const url = new URL(SERVER);
  url.pathname = '/muxledger_demo';
  const db = new Database({ connectionString: url.href, max: 30 });
  await migrate(db, MIGRATIONS);
  await pinNetwork(db, PASSPHRASE);
  return { db, url: url.href };
}

async function main() {
  console.log('Setting up the network…');
  const chain = await Chain.create(RPC_URL, PASSPHRASE);
  const feeSource = await chain.fundedAccount();
  const { db, url } = await freshDatabase();
  const system = await System.attach({
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    db,
    drop: () => db.close(),
    databaseUrl: url,
    feeSources: [feeSource.secret()],
    port: PORT,
    chain,
  });
  const usdc = await chain.issueAsset('USDC', { clawback: true });
  const eurc = await chain.issueAsset('EURC');
  const payer = await chain.holder(usdc, 1_000_000_0000000n);
  const euroPayer = await chain.holder(eurc, 50_000_0000000n);
  const { mux, apiKey, receiver, pool } = await system.business([usdc, eurc], {
    maxPerTransfer: 5_000_0000000n,
    maxPerWindow: 50_000_0000000n,
  });
  await db.query(`UPDATE tenants SET name = 'Acme Pay'`);
  system.start();

  console.log('Creating customers and making payments…');
  const names = ['user_8841', 'user_8842', 'user_8850', 'user_9001', 'user_9002', 'treasury'];
  const customers = [];
  for (const external_ref of names) {
    customers.push(await mux.customers.create({ external_ref }));
  }
  const unit = 10_000_000n;
  const amounts = [250n, 1_200n, 75n, 3_400n, 18n];
  for (const [i, amount] of amounts.entries()) {
    await chain.transfer(payer, usdc.contract, customers[i]!.address_w, amount * unit);
  }
  await chain.transfer(euroPayer, eurc.contract, customers[1]!.address_w, 640n * unit);
  await chain.transfer(payer, usdc.contract, pool.address, 99n * unit);
  const { encodeMuxedContract } = await import('@muxledger/stellar');
  await chain.transfer(
    payer,
    usdc.contract,
    encodeMuxedContract(pool.address, 424_242n),
    12n * unit,
  );
  const fake = await chain.issueAsset('USDC');
  const scammer = await chain.holder(fake, 10n ** 12n);
  await chain.transfer(scammer, fake.contract, customers[0]!.address_w, 10n ** 12n);

  for (let i = 0; i < 100; i++) {
    const [b] = await mux.customers.balances(customers[4]!.customer_id);
    const { open } = await mux.status();
    if (b && b.balance !== '0' && open.suspense === 2) break;
    await sleep(300);
  }
  await mux.transfers.create({
    from_customer_id: customers[3]!.customer_id,
    to_customer_id: customers[2]!.customer_id,
    asset: 'USDC',
    amount: 400n * unit,
    memo: 'rent',
  });
  const recipient = await chain.holder(usdc, 0n);
  const paid = await mux.withdrawals.create({
    customer_id: customers[1]!.customer_id,
    asset: 'USDC',
    amount: 300n * unit,
    fee: 1n * unit,
    destination: recipient.publicKey(),
  });
  await mux.withdrawals.create({
    customer_id: customers[0]!.customer_id,
    asset: 'USDC',
    amount: 20n * unit,
    destination: Keypair.random().publicKey(),
  });
  await mux.withdrawals.waitFor(paid.withdrawal_id, { pollMs: 300 });
  await mux.reconciliation.run();
  await sleep(4_000);

  console.log(`
Running. Press Ctrl+C to stop.

  API        ${system.apiUrl}
  API key    ${apiKey}
  Pool       ${pool.address}
  Webhooks   ${receiver.events.length} received and verified so far

Dashboard, in another terminal:

  cd apps/dashboard
  MUXLEDGER_API_URL=${system.apiUrl} STELLAR_RPC_URL=${RPC_URL} \\
  DASHBOARD_SECRET=$(openssl rand -hex 32) DASHBOARD_INSECURE_COOKIE=true pnpm dev

Pay page: http://localhost:3000/pay/${customers[0]!.address_w}
`);
  process.once('SIGINT', async () => {
    await system.destroy().catch(() => {});
    process.exit(0);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
