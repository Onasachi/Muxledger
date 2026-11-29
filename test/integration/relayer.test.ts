import { checkInvariants } from '@muxledger/core';
import { encodeMuxedContract, simulateRead } from '@muxledger/stellar';
import { Address, type Keypair, scValToNative, xdr } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { TestAsset } from '../helpers/chain.js';
import { type Business, eventually, System } from '../helpers/system.js';

/**
 * Payouts through a real OpenZeppelin Relayer (Channels plugin).
 *
 * The plugin only knows the Testnet and Mainnet passphrases, so this needs a local network
 * that uses the Testnet one. See docs/testing.md. Skipped unless TEST_RELAYER_URL is set.
 */
const RELAYER_URL = process.env['TEST_RELAYER_URL'];

describe.skipIf(!RELAYER_URL)('OpenZeppelin Relayer', () => {
  let system: System;
  let usd: TestAsset;
  let sender: Keypair;
  let acme: Business;

  beforeAll(async () => {
    system = await System.create(
      inject('rpcUrl'),
      inject('networkPassphrase'),
      inject('databaseUrl'),
    );
    system.config.submitter = {
      kind: 'relayer',
      url: RELAYER_URL!,
      apiKey: process.env['TEST_RELAYER_API_KEY']!,
      pluginId: process.env['TEST_RELAYER_PLUGIN_ID'] ?? 'channels',
      // More than the Relayer has channels, on purpose.
      concurrency: 5,
    };
    usd = await system.chain.issueAsset('USDX');
    sender = await system.chain.holder(usd, 1_000_000n);
    acme = await system.business([usd]);
    system.start();
  });
  afterAll(() => system?.destroy());

  async function funded(amount: bigint) {
    const c = await acme.mux.customers.create({ external_ref: `r_${Date.now()}` });
    await system.chain.transfer(sender, usd.contract, c.address_w, amount);
    await eventually(
      async () => (await acme.mux.customers.balances(c.customer_id))[0]!.balance !== '0',
      'deposit',
    );
    return c;
  }

  const balanceOf = async (address: string) => {
    const { value } = await simulateRead(system.chain.rpc, system.chain.networkPassphrase, {
      contract: usd.contract,
      method: 'balance',
      args: [new Address(address).toScVal()],
    });
    return scValToNative(value) as bigint;
  };

  it('pays G and W destinations, with the Relayer paying the fees', async () => {
    const c = await funded(1_000n);
    const recipient = await system.chain.holder(usd, 0n);
    const other = await system.chain.deployPool([usd.contract]);
    for (const [destination, holder] of [
      [recipient.publicKey(), recipient.publicKey()],
      [encodeMuxedContract(other.address, 2n ** 64n - 1n), other.address],
    ] as const) {
      const w = await acme.mux.withdrawals.create({
        customer_id: c.customer_id,
        asset: 'USDX',
        amount: 100n,
        destination,
      });
      const done = await acme.mux.withdrawals.waitFor(w.withdrawal_id, { pollMs: 300 });
      expect(done).toMatchObject({ status: 'confirmed', error: null });
      expect(await balanceOf(holder)).toBe(100n);

      // Recognised through the fee-bump envelope the Relayer wrapped around it.
      const tx = await system.chain.rpc.getTransaction(done.tx_hash!);
      expect(xdr.TransactionEnvelope.fromXdr(tx.envelopeXdr!, 'base64').type).toBe(
        'envelopeTypeTxFeeBump',
      );
    }
    expect((await acme.mux.status()).withdrawals.paused).toBe(false);
    expect(await checkInvariants(system.db)).toEqual([]);
  });

  it('pays several at once', async () => {
    const c = await funded(1_000n);
    const recipient = await system.chain.holder(usd, 0n);
    const ids = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const w = await acme.mux.withdrawals.create({
          customer_id: c.customer_id,
          asset: 'USDX',
          amount: 10n,
          destination: recipient.publicKey(),
        });
        return w.withdrawal_id;
      }),
    );
    for (const id of ids) {
      expect((await acme.mux.withdrawals.waitFor(id, { pollMs: 300 })).status).toBe('confirmed');
    }
    expect(await balanceOf(recipient.publicKey())).toBe(50n);
  });
});
