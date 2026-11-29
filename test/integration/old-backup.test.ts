import { Database, getWithdrawal, latestReconciliations } from '@muxledger/core';
import { readNonce, simulateRead, sleep } from '@muxledger/stellar';
import { Address, scValToNative } from '@stellar/stellar-sdk';
import pg from 'pg';
import { expect, inject, it } from 'vitest';
import { ChaosRpc, eventually, System } from '../helpers/system.js';

/** Waits until the chain has forgotten a nonce: about a quarter of an hour on a local network. */
const run = process.env['TEST_OLD_BACKUP'] ? it : it.skip;

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: inject('databaseUrl') });
  await client.connect();
  await client.query(sql);
  await client.end();
}

/** The same deployment on another database, and perhaps with another RPC. */
async function on(system: System, databaseUrl: string, rpcUrl = system.chain.rpcUrl) {
  const { submitter } = system.config;
  if (submitter.kind !== 'direct') throw new Error('unreachable');
  const db = new Database({ connectionString: databaseUrl, max: 20 });
  const other = await System.attach({
    rpcUrl,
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

run(
  'a backup that is older than what the chain remembers does not pay again, whatever the RPC leaves out',
  async () => {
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
    first.start(['api', 'ingestor', 'reconciler']);
    const c = await acme.mux.customers.create({ external_ref: 'user_1' });
    await chain.transfer(sender, usd.contract, c.address_w, 100n);
    // Without other people's money in the pool there would be nothing to pay twice with.
    const other = await acme.mux.customers.create({ external_ref: 'user_2' });
    await chain.transfer(sender, usd.contract, other.address_w, 500n);
    await eventually(
      async () => (await acme.mux.customers.balances(other.customer_id))[0]!.balance === '500',
      'deposits',
    );
    const { withdrawal_id: id } = await acme.mux.withdrawals.create({
      customer_id: c.customer_id,
      asset: 'USDX',
      amount: 60n,
      destination: recipient.publicKey(),
    });
    // It is proven, and not signed yet, when the backup is taken.
    await eventually(async () => {
      await first.db.query(`SELECT pg_notify('muxledger_reconcile', $1)`, [acme.tenant.id]);
      const { rows } = await first.db.query<{ proven: boolean }>(
        'SELECT books_proven(tenant_id, asset_id, requested_ledger) AS proven FROM withdrawals WHERE id = $1',
        [id],
      );
      return rows[0]!.proven;
    }, 'proof');
    const { nonce } = await getWithdrawal(first.db, acme.tenant.id, id);
    await first.stop();
    await first.db.close();
    const url = new URL(first.config.databaseUrl);
    const name = url.pathname.slice(1);
    const copy = new URL(url);
    copy.pathname = `/${name}_backup`;
    await admin(`CREATE DATABASE ${name}_backup TEMPLATE ${name}`);

    // Then it is paid, and the chain forgets that its nonce was spent.
    const original = await on(first, url.href);
    original.start();
    expect((await acme.mux.withdrawals.waitFor(id, { pollMs: 200 })).status).toBe('confirmed');
    expect(await received()).toBe(60n);
    await original.destroy();
    const paid = await chain.rpc.getLatestLedger();
    const { spent, rememberedFor } = await readNonce(chain.rpc, acme.pool.address, nonce);
    expect(spent).toBe(true);
    await eventually(
      async () => {
        await sleep(5_000);
        return !(await readNonce(chain.rpc, acme.pool.address, nonce)).spent;
      },
      'the chain to forget',
      40 * 60_000,
    );
    expect((await chain.rpc.getLatestLedger()) - paid).toBeGreaterThan(rememberedFor - 20);

    // The backup is started. The RPC that serves events leaves the payout out; the other is
    // honest, but when it was asked, ingestion had not got anywhere.
    const liar = await new ChaosRpc(chain.rpcUrl).start();
    liar.loseTransfersFrom = [acme.pool.address];
    const restored = await on(first, copy.href, liar.url);
    restored.start(['api', 'withdrawals', 'reconciler']);
    await sleep(40_000);
    const late = await on(first, copy.href, liar.url);
    late.start(['ingestor']);
    for (let i = 0; i < 90; i++) {
      await sleep(1_000);
      expect(await received()).toBe(60n);
    }
    expect((await getWithdrawal(restored.db, acme.tenant.id, id)).status).toBe('pending');
    const [verdict] = await latestReconciliations(restored.db, acme.tenant.id);
    expect(verdict).toMatchObject({ status: 'mismatch', difference: -60n });
    expect((await acme.mux.status()).withdrawals.paused).toBe(true);

    await late.destroy();
    await restored.destroy();
    liar.stop();
    first.rpc.stop();
    acme.receiver.stop();
    await admin(`DROP DATABASE ${name}_backup WITH (FORCE)`);
    await admin(`DROP DATABASE ${name} WITH (FORCE)`);
  },
  60 * 60_000,
);
