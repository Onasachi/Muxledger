import {
  addMembership,
  createBusinessKey,
  createInvitation,
  createTenant,
  Database,
  type Developer,
  finishSignIn,
  ROLES,
  startSignIn,
} from '@muxledger/core';
import { MuxLedger } from '@muxledger/sdk';
import { readContractInstance } from '@muxledger/stellar';
import { Keypair } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { type BusinessMaker, businessMaker } from '../../apps/muxledger/src/onboarding/business.js';
import { hostedAssets } from '../../apps/muxledger/src/onboarding/config.js';
import type { TestAsset } from '../helpers/chain.js';
import { asRole } from '../helpers/db.js';
import { System } from '../helpers/system.js';

/** 100 a payout and 1,000 a day, as on Testnet. */
const PER_PAYOUT = 1_000_000_000n;
const PER_DAY = 10_000_000_000n;
/** Ledgers in a day, at five seconds each. */
const DAY = 17_280;

let system: System;
let usd: TestAsset;
let onboarding: Database;
let maker: BusinessMaker;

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
  maker = businessMaker({
    db: onboarding,
    rpc: chain.rpc,
    networkPassphrase: chain.networkPassphrase,
    deployer: await chain.fundedAccount(),
    assets: hostedAssets(
      `native=${PER_PAYOUT}/${PER_DAY},USDC:${usd.issuer.publicKey()}=${PER_PAYOUT}/${PER_DAY}`,
      chain.networkPassphrase,
    ),
    maxBusinesses: 1,
  });
  system.start();
});
afterAll(async () => {
  await system?.destroy();
  await onboarding?.close();
});

/** A developer who signed in with a wallet, invited. */
async function signedIn(): Promise<Developer> {
  const wallet = Keypair.random();
  const { code } = await createInvitation(system.db, { uses: 1, days: 1 });
  const { nonce, message } = await startSignIn(onboarding, wallet.publicKey());
  const { developer } = await finishSignIn(onboarding, {
    nonce,
    signature: wallet.signMessage(message),
    invitation: code,
  });
  return developer;
}

describe('a business made for a developer who signed in with a wallet', () => {
  it('has no pooled account: its customers hold their own', async () => {
    const developer = await signedIn();
    const business = await maker.make(developer, 'Hosted shop');
    expect(business.account).toBeNull();
    await expect(maker.make(developer, 'Another')).rejects.toMatchObject({ code: 'limit_reached' });
    // Nothing of it to keep on chain.
    expect(await maker.keep()).toEqual([]);

    const { key } = await createBusinessKey(onboarding, developer.id, business.tenantId, {
      name: 'backend',
      scopes: ['read', 'write'],
    });
    const mux = new MuxLedger({ baseUrl: system.apiUrl, apiKey: key });
    const status = await mux.status();
    expect(status.tenant).toMatchObject({ tenant_id: business.tenantId, account: null });
    expect(status.ingestion).toMatchObject({ latest_ledger: null, error: null });
    // What is of a pooled account is refused, plainly.
    await expect(mux.customers.create({ external_ref: 'first-customer' })).rejects.toMatchObject({
      status: 409,
      code: 'no_pooled_account',
    });
    expect((await mux.assets.list()).map((a) => a.asset).sort()).toEqual(['USDC', 'XLM']);
  });
});

describe('the pooled account of a business made before they were retired', () => {
  it('is kept from being archived, for months, not for the week that a new contract lives', async () => {
    const { chain } = system;
    const pool = await chain.deployPool([usd.contract]);
    // As onboarding made them then: the developer runs it.
    const developer = await signedIn();
    await system.db.tx(async (tx) => {
      const tenant = await createTenant(tx, {
        name: 'Former shop',
        account: pool.address,
        startLedger: await chain.rpc.getLatestLedger(),
      });
      await addMembership(tx, developer.id, tenant.id);
    });

    expect(await maker.keep()).toContain(pool.address);
    const { liveUntilLedger, ledger } = await readContractInstance(chain.rpc, pool.address);
    expect((liveUntilLedger ?? 0) - ledger).toBeGreaterThan(100 * DAY);
    expect(await maker.keep()).toEqual([]);
    // (On Testnet, ledgers take five seconds, and there are several to wait for.)
  }, 600_000);
});
