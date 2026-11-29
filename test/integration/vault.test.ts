import {
  DirectSubmitter,
  deployPooledAccount,
  hostFunction,
  randomNonce,
  signAuthEntry,
  transferCall,
  unsignedAuthEntry,
  VaultTransitSigner,
  VerifiedSigner,
} from '@muxledger/stellar';
import { hash, Keypair } from '@stellar/stellar-sdk';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { artifacts, Chain } from '../helpers/chain.js';

const ADDRESS = process.env['TEST_VAULT_ADDR'] ?? 'http://localhost:58200';

/** The operator key lives in a real Vault and is used for a real payout. */
describe('operator key in Vault', () => {
  const key = `operator-${Date.now()}`;
  const vault = async (method: string, path: string, body?: object) => {
    const r = await fetch(`${ADDRESS}/v1/${path}`, {
      method,
      headers: { 'x-vault-token': 'root' },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!r.ok && r.status !== 400) throw new Error(`vault: HTTP ${r.status}`);
  };
  beforeAll(async () => {
    await vault('POST', 'sys/mounts/transit', { type: 'transit' });
    await vault('POST', `transit/keys/${key}`, { type: 'ed25519', exportable: false });
  });

  it('authorizes a payout on-chain without ever leaving Vault', async () => {
    const signer = new VerifiedSigner(
      new VaultTransitSigner({ address: ADDRESS, token: 'root', key }),
    );
    const chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
    const usd = await chain.issueAsset('USDX');
    const pool = await deployPooledAccount(chain.context(), artifacts(), chain.shared, {
      admins: [Keypair.random().rawPublicKey()],
      adminThreshold: 1,
      operator: await signer.publicKey(),
      guardians: [],
      salt: hash(key),
      payouts: [
        {
          token: usd.contract,
          limits: {
            maxPerTransfer: 100n,
            maxPerWindow: 100n,
            windowSeconds: 86_400n,
            allowedDestinations: [],
          },
        },
      ],
    });
    const holder = await chain.holder(usd, 1_000n);
    await chain.transfer(holder, usd.contract, pool.account, 100n);

    const call = transferCall({
      token: usd.contract,
      from: pool.account,
      to: holder.publicKey(),
      amount: 60n,
    });
    const entry = await signAuthEntry({
      entry: unsignedAuthEntry({
        account: pool.account,
        call,
        nonce: randomNonce(),
        expirationLedger: (await chain.rpc.getLatestLedger()) + 60,
      }),
      contextRuleId: pool.rules[0]!.ruleId,
      verifier: chain.shared.ed25519Verifier,
      signer,
      networkPassphrase: chain.networkPassphrase,
    });
    const outcome = await new DirectSubmitter({
      rpc: chain.rpc,
      networkPassphrase: chain.networkPassphrase,
      sources: [chain.root],
      pollMs: 200,
    }).submit(hostFunction(call), entry);
    expect(outcome.status).toBe('accepted');
  });
});
