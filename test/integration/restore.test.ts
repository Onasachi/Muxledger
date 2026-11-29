import { adjust, checkInvariants, Database, failWithdrawal } from '@muxledger/core';
import { simulateRead, sleep } from '@muxledger/stellar';
import { Address, scValToNative } from '@stellar/stellar-sdk';
import pg from 'pg';
import { expect, inject, it } from 'vitest';
import { eventually, System } from '../helpers/system.js';

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: inject('databaseUrl') });
  await client.connect();
  await client.query(sql);
  await client.end();
}

/** The same deployment on another database. */
async function on(system: System, databaseUrl: string): Promise<System> {
  const { submitter } = system.config;
  if (submitter.kind !== 'direct') throw new Error('unreachable');
  const db = new Database({ connectionString: databaseUrl, max: 20 });
  const other = await System.attach({
    rpcUrl: system.chain.rpcUrl,
    networkPassphrase: system.chain.networkPassphrase,
    db,
    drop: () => db.close(),
    databaseUrl,
    feeSources: submitter.secrets,
    port: Number(new URL(system.apiUrl).port),
    chain: system.chain,
  });
  other.config.encryptionKey = system.config.encryptionKey;
  for (const [account, signer] of system.signers) other.signers.set(account, signer);
  return other;
}

it('a database restored from an old backup does not pay again', async () => {
  const first = await System.create(
    inject('rpcUrl'),
    inject('networkPassphrase'),
    inject('databaseUrl'),
  );
  const { chain } = first;
  const usd = await chain.issueAsset('USDX');
  const sender = await chain.holder(usd, 1_000n);
  const recipient = await chain.holder(usd, 0n);
  const acme = await first.business([usd]);
  const received = async () => {
    const { value } = await simulateRead(chain.rpc, chain.networkPassphrase, {
      contract: usd.contract,
      method: 'balance',
      args: [new Address(recipient.publicKey()).toScVal()],
    });
    return scValToNative(value) as bigint;
  };

  // A payout is requested. That is when the backup is taken.
  first.start(['api', 'ingestor']);
  const c = await acme.mux.customers.create({ external_ref: 'user_1' });
  await chain.transfer(sender, usd.contract, c.address_w, 100n);
  // Without other people's money in the pool there would be nothing to pay twice with.
  const other = await acme.mux.customers.create({ external_ref: 'user_2' });
  await chain.transfer(sender, usd.contract, other.address_w, 500n);
  await eventually(
    async () => (await acme.mux.customers.balances(c.customer_id))[0]!.balance === '100',
    'deposit',
  );
  const { withdrawal_id: id } = await acme.mux.withdrawals.create({
    customer_id: c.customer_id,
    asset: 'USDX',
    amount: 60n,
    destination: recipient.publicKey(),
  });
  await first.stop();
  await first.db.close();
  const url = new URL(first.config.databaseUrl);
  const name = url.pathname.slice(1);
  const copy = new URL(url);
  copy.pathname = `/${name}_backup`;
  await admin(`CREATE DATABASE ${name}_backup TEMPLATE ${name}`);

  // Then it is paid, and some time passes.
  const original = await on(first, url.href);
  original.start();
  expect((await acme.mux.withdrawals.waitFor(id, { pollMs: 200 })).status).toBe('confirmed');
  expect(await received()).toBe(60n);
  await original.destroy();
  const paidBefore = await chain.rpc.getLatestLedger();
  await eventually(
    async () => (await chain.rpc.getLatestLedger()) > paidBefore + 25,
    'time to pass',
  );

  // The backup is restored. The payout is pending again, and the worker is up first.
  const restored = await on(first, copy.href);
  restored.start(['api', 'withdrawals']);
  expect((await acme.mux.withdrawals.get(id)).status).toBe('pending');
  for (let i = 0; i < 10; i++) {
    await restored.db.query('UPDATE withdrawals SET next_attempt_at = now()');
    await sleep(500);
  }
  expect((await acme.mux.withdrawals.get(id)).status).toBe('pending');
  await restored.stop();

  // Ingestion finds an outflow that this database knows nothing about.
  restored.start();
  await eventually(async () => (await acme.mux.status()).withdrawals.paused, 'the breaker');
  for (let i = 0; i < 6; i++) {
    await restored.db.query('UPDATE withdrawals SET next_attempt_at = now()');
    await sleep(500);
  }
  expect(await received()).toBe(60n);
  expect((await acme.mux.withdrawals.get(id)).status).toBe('pending');
  expect((await acme.mux.customers.balances(c.customer_id))[0]).toMatchObject({
    balance: '100',
    held: '60',
  });

  // As in the runbook: cancel what was paid already, and charge the customer for it.
  await restored.db.tx((tx) => failWithdrawal(tx, id, { code: 'cancelled', message: 'paid' }));
  await restored.db.tx((tx) =>
    adjust(tx, acme.tenant.id, {
      asset: 'USDX',
      from: c.customer_id,
      to: 'suspense',
      amount: 60n,
      reason: 'paid before the restore',
      actor: 'test',
    }),
  );
  await acme.mux.withdrawals.resume();
  expect((await acme.mux.customers.balances(c.customer_id))[0]).toMatchObject({
    balance: '40',
    held: '0',
  });
  const [asset] = await acme.mux.assets.list();
  expect(asset!.totals).toMatchObject({ customers: '540', suspense: '0', pool: '540' });
  expect(await first.onChain(acme, usd)).toBe(540n);
  expect(await checkInvariants(restored.db)).toEqual([]);

  await restored.destroy();
  first.rpc.stop();
  acme.receiver.stop();
  await admin(`DROP DATABASE ${name}_backup WITH (FORCE)`);
  await admin(`DROP DATABASE ${name} WITH (FORCE)`);
});
