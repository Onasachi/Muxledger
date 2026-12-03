import {
  ADMIN_RULE_ID,
  attachSignatures,
  authEntryDigest,
  deployOwnedAccount,
  deploySharedContracts,
  hostFunction,
  passkeySigner,
  randomNonce,
  type SharedContracts,
  sendAndWait,
  simulateRead,
  transferCall,
  unsignedAuthEntry,
  webAuthnSignature,
} from '@muxledger/stellar';
import { Address, type Keypair, Operation, scValToNative } from '@stellar/stellar-sdk';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { artifacts, Chain, type TestAsset } from '../helpers/chain.js';
import { SIGNING_DOMAIN, TestPasskey } from '../helpers/passkey.js';

let chain: Chain;
let usd: TestAsset;
let shared: SharedContracts;
/** Pays every fee, as a developer who sponsors their users does. */
let sponsor: Keypair;

beforeAll(async () => {
  chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
  usd = await chain.issueAsset('USDC');
  sponsor = await chain.fundedAccount();
  shared = await deploySharedContracts(chain.context(sponsor), artifacts());
}, 600_000);

const balance = async (token: string, of: string) =>
  scValToNative(
    (
      await simulateRead(chain.rpc, chain.networkPassphrase, {
        contract: token,
        method: 'balance',
        args: [new Address(of).toScVal()],
      })
    ).value,
  ) as bigint;

/**
 * Sends `amount` from `account` to `to`, with an authorization that `passkey` signed on a page of
 * `domain`, or none at all. The sponsor submits it, and pays.
 */
async function pay(params: {
  account: string;
  owner: TestPasskey;
  passkey: TestPasskey | null;
  domain?: string;
  to: string;
  amount: bigint;
}) {
  const call = transferCall({
    token: usd.contract,
    from: params.account,
    to: params.to,
    amount: params.amount,
  });
  const auth = [];
  if (params.passkey) {
    const entry = unsignedAuthEntry({
      account: params.account,
      call,
      nonce: randomNonce(),
      expirationLedger: (await chain.rpc.getLatestLedger()) + 100,
    });
    const digest = authEntryDigest(entry, [ADMIN_RULE_ID], chain.networkPassphrase);
    const signature = webAuthnSignature(params.passkey.assert(digest, params.domain));
    auth.push(
      await attachSignatures(
        entry,
        // (The owner's signer, whoever signed: a stranger's key is no signer of this account.)
        [{ signer: passkeySigner(shared, params.owner.keyData()), signature }],
        [ADMIN_RULE_ID],
        chain.networkPassphrase,
      ),
    );
  }
  return sendAndWait({
    rpc: chain.rpc,
    networkPassphrase: chain.networkPassphrase,
    source: sponsor,
    operation: Operation.invokeHostFunction({ func: hostFunction(call), auth }),
  });
}

describe('an account that only its owner controls', () => {
  it('takes deposits, and pays out only with its owner’s passkey', async () => {
    const owner = new TestPasskey();
    const { account } = await deployOwnedAccount(chain.context(sponsor), artifacts(), shared, {
      signers: [passkeySigner(shared, owner.keyData())],
      salt: crypto.getRandomValues(new Uint8Array(32)),
    });
    expect(account).toMatch(/^C[A-Z2-7]{55}$/);

    // Anybody can pay it.
    const payer = await chain.holder(usd, 50_000_000n);
    await chain.transfer(payer, usd.contract, account, 30_000_000n);
    expect(await balance(usd.contract, account)).toBe(30_000_000n);

    // Its owner pays out, approving with the passkey. The sponsor pays the fee.
    const recipient = await chain.holder(usd, 0n);
    await pay({ account, owner, passkey: owner, to: recipient.publicKey(), amount: 12_000_000n });
    expect(await balance(usd.contract, recipient.publicKey())).toBe(12_000_000n);
    expect(await balance(usd.contract, account)).toBe(18_000_000n);

    // Nobody else moves a unit: not the sponsor (who deployed it and pays for it), not another
    // passkey, not the owner's passkey on another website.
    const thief = recipient.publicKey();
    for (const attempt of [
      { passkey: null },
      { passkey: new TestPasskey() },
      { passkey: owner, domain: 'developer.example' },
    ]) {
      await expect(
        pay({ account, owner, ...attempt, to: thief, amount: 1n }),
        JSON.stringify({
          passkey: attempt.passkey === owner ? 'owner' : attempt.passkey && 'other',
          domain: attempt.domain ?? SIGNING_DOMAIN,
        }),
      ).rejects.toThrow();
    }
    expect(await balance(usd.contract, account)).toBe(18_000_000n);

    // It never needed XLM: whoever sponsors it pays.
    expect(await balance(await chain.nativeContract(), account)).toBe(0n);
  }, 600_000);
});
