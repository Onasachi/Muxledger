import { randomBytes } from 'node:crypto';
import {
  createBusinessKey,
  createInvitation,
  Database,
  finishSignIn,
  openOperatorKey,
  ROLES,
  SecretBox,
  startSignIn,
} from '@muxledger/core';
import { MuxLedger } from '@muxledger/sdk';
import {
  readContextRules,
  readContractInstance,
  readGuardians,
  readPayoutStatus,
  readThreshold,
  simulateRead,
} from '@muxledger/stellar';
import { Address, Keypair, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { artifacts } from '../../apps/muxledger/src/commands/account.js';
import { type BusinessMaker, businessMaker } from '../../apps/muxledger/src/onboarding/business.js';
import { hostedAssets } from '../../apps/muxledger/src/onboarding/config.js';
import { signerPool } from '../../apps/muxledger/src/signers.js';
import type { TestAsset } from '../helpers/chain.js';
import { asRole } from '../helpers/db.js';
import { eventually, System } from '../helpers/system.js';

/** 100 a payout and 1,000 a day, as on Testnet. */
const PER_PAYOUT = 1_000_000_000n;
const PER_DAY = 10_000_000_000n;

let system: System;
let usd: TestAsset;
let onboarding: Database;
let withdrawals: Database;
let maker: BusinessMaker;
const sealKey = randomBytes(32).toString('hex');
const sealBox = new SecretBox(sealKey);

beforeAll(async () => {
  system = await System.create(
    inject('rpcUrl'),
    inject('networkPassphrase'),
    inject('databaseUrl'),
  );
  const { chain } = system;
  usd = await chain.issueAsset('USDC');
  await chain.nativeContract();
  onboarding = new Database({
    connectionString: asRole(system.config.databaseUrl, ROLES.onboarding),
  });
  withdrawals = new Database({
    connectionString: asRole(system.config.databaseUrl, ROLES.withdrawals),
  });
  maker = businessMaker({
    db: onboarding,
    rpc: chain.rpc,
    networkPassphrase: chain.networkPassphrase,
    deployer: await chain.fundedAccount(),
    wasm: artifacts(),
    sealBox,
    assets: hostedAssets(
      `native=${PER_PAYOUT}/${PER_DAY},USDC:${usd.issuer.publicKey()}=${PER_PAYOUT}/${PER_DAY}`,
      chain.networkPassphrase,
    ),
    maxBusinesses: 1,
  });
  // Payouts are signed with the key that onboarding sealed, read by the withdrawals role.
  system.start(
    undefined,
    signerPool(chain.networkPassphrase, { OPERATOR_SEAL_KEY: sealKey }, withdrawals),
  );
});
afterAll(async () => {
  await system?.destroy();
  await onboarding?.close();
  await withdrawals?.close();
});

describe('a business made for a developer who signed in with a wallet', () => {
  it('is theirs on chain, and pays out with a key of its own', async () => {
    const { chain } = system;
    const wallet = Keypair.random();
    const { code } = await createInvitation(system.db, { uses: 1, days: 1 });
    const { nonce, message } = await startSignIn(onboarding, wallet.publicKey());
    const { developer } = await finishSignIn(onboarding, {
      nonce,
      signature: wallet.signMessage(message),
      invitation: code,
    });

    const business = await maker.make(developer, 'Hosted shop');
    await expect(maker.make(developer, 'Another')).rejects.toMatchObject({ code: 'limit_reached' });

    // It is kept from being archived: for months, not for the week that a new contract lives.
    await maker.keep();
    const { liveUntilLedger, ledger } = await readContractInstance(chain.rpc, business.account);
    expect((liveUntilLedger ?? 0) - ledger).toBeGreaterThan(100 * 17_280);
    expect(await maker.keep()).toEqual([]);

    // Only the wallet can change who moves money, or stop it.
    const rules = await readContextRules(chain.rpc, chain.networkPassphrase, business.account);
    const keyOf = (rule: (typeof rules)[number]) =>
      rule.signers.map((s) =>
        s.kind === 'external' ? StrKey.encodeEd25519PublicKey(s.publicKey) : s.address,
      );
    const admin = rules.find((r) => r.contract === null)!;
    expect(keyOf(admin)).toEqual([wallet.publicKey()]);
    const threshold = await readThreshold(chain.rpc, chain.networkPassphrase, {
      policy: admin.policies[0]!.address,
      account: business.account,
      ruleId: admin.id,
    });
    expect(threshold).toBe(1);
    const { guardians, frozen } = await readGuardians(
      chain.rpc,
      chain.networkPassphrase,
      business.account,
    );
    expect(guardians).toEqual([wallet.publicKey()]);
    expect(frozen).toBe(false);

    // The server's key pays out, within limits, and does nothing else.
    const { rows } = await system.db.query<{ operator_key_ref: string }>(
      'SELECT operator_key_ref FROM tenants WHERE id = $1',
      [business.tenantId],
    );
    const sealed = rows[0]!.operator_key_ref.replace(/^sealed:/, '');
    const { publicKey: operator } = await openOperatorKey(withdrawals, sealBox, sealed);
    expect(operator).not.toBe(wallet.publicKey());
    const payouts = rules.filter((r) => r.contract !== null);
    expect(payouts.map((r) => r.contract).sort()).toEqual(
      [usd.contract, await chain.nativeContract()].sort(),
    );
    for (const rule of payouts) {
      expect(keyOf(rule)).toEqual([operator]);
      const status = await readPayoutStatus(chain.rpc, chain.networkPassphrase, {
        policy: rule.policies[0]!.address,
        account: business.account,
        ruleId: rule.id,
      });
      expect(status).toMatchObject({ maxPerTransfer: PER_PAYOUT, maxPerWindow: PER_DAY });
    }

    // A deposit is booked, and a payout lands, signed with the sealed key.
    const { key } = await createBusinessKey(onboarding, developer.id, business.tenantId, {
      name: 'backend',
      scopes: ['read', 'write', 'withdraw'],
    });
    const mux = new MuxLedger({ baseUrl: system.apiUrl, apiKey: key });
    const customer = await mux.customers.create({ external_ref: 'first-customer' });
    const sender = await chain.holder(usd, 50_000_000n);
    await chain.transfer(sender, usd.contract, customer.address_w, 30_000_000n);
    await eventually(
      async () => (await mux.customers.balances(customer.customer_id))[0]?.balance === '30000000',
      'the deposit is booked',
    );
    const recipient = await chain.holder(usd, 0n);
    const payout = await mux.withdrawals.create({
      customer_id: customer.customer_id,
      asset: 'USDC',
      amount: 12_000_000n,
      destination: recipient.publicKey(),
    });
    const done = await mux.withdrawals.waitFor(payout.withdrawal_id, { pollMs: 500 });
    expect(done).toMatchObject({ status: 'confirmed', error: null });
    const { value } = await simulateRead(chain.rpc, chain.networkPassphrase, {
      contract: usd.contract,
      method: 'balance',
      args: [new Address(recipient.publicKey()).toScVal()],
    });
    expect(scValToNative(value)).toBe(12_000_000n);
    // (On Testnet, ledgers take five seconds, and there are many to wait for.)
  }, 600_000);
});
