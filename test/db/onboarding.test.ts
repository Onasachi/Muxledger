import { randomBytes } from 'node:crypto';
import {
  addMembership,
  authenticate,
  businessesOf,
  businessKeys,
  businessWebhook,
  createApiKey,
  createAsset,
  createBusinessKey,
  createCustomer,
  createCustomerAccount,
  createInvitation,
  createTenant,
  type Database,
  type Developer,
  decideAccessRequest,
  developerActor,
  finishSignIn,
  forgetAccessRequest,
  hasPool,
  listAccessRequests,
  listInvitations,
  openOperatorKey,
  pruneChallenges,
  requestAccess,
  revokeBusinessKey,
  SecretBox,
  setBusinessWebhook,
  signInMessage,
  startSignIn,
  storeOperatorKey,
  type Tenant,
  webhookSecrets,
} from '@muxledger/core';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { resolveSigner } from '../../apps/muxledger/src/signers.js';
import { createDatabase, type RoleName } from '../helpers/db.js';

const webhookBox = new SecretBox('11'.repeat(32));
const sealBox = new SecretBox('22'.repeat(32));
const contract = () => StrKey.encodeContract(randomBytes(32));

let db: Database;
let owner: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;
let onboarding: Database;
beforeEach(async () => {
  ({ db, owner, as, drop } = await createDatabase(inject('databaseUrl')));
  onboarding = as('onboarding');
});
afterEach(async () => {
  await drop();
});

/** Signs in with a wallet, through the onboarding role. */
async function signIn(wallet: Keypair, invitation?: string | null) {
  const { nonce, message } = await startSignIn(onboarding, wallet.publicKey());
  return finishSignIn(onboarding, {
    nonce,
    signature: wallet.signMessage(message),
    invitation: invitation ?? null,
  });
}

async function newDeveloper(): Promise<Developer> {
  const { code } = await createInvitation(db, { uses: 1, days: 1 });
  return (await signIn(Keypair.random(), code)).developer;
}

/**
 * What the onboarding service does: one transaction, as its own role. Its customers hold their own
 * accounts: no pooled account, no payout key.
 */
async function hostedBusiness(developer: Developer, name = 'Shop'): Promise<Tenant> {
  const actor = developerActor(developer.id);
  return onboarding.tx(async (tx) => {
    const tenant = await createTenant(tx, { name, startLedger: 1_000, actor });
    for (const code of ['XLM', 'USDC']) {
      await createAsset(tx, {
        tenantId: tenant.id,
        contract: contract(),
        code,
        issuer: code === 'XLM' ? null : Keypair.random().publicKey(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: 1_000,
        actor,
      });
    }
    await addMembership(tx, developer.id, tenant.id);
    return tenant;
  });
}

/**
 * A business that onboarding made before pooled accounts were retired, with one and a payout key
 * sealed for it: there are such, and they keep working. (Onboarding cannot make one now.)
 */
async function formerBusiness(developer: Developer, name = 'Former shop'): Promise<Tenant> {
  const operator = Keypair.random();
  return db.tx(async (tx) => {
    const { ref } = await storeOperatorKey(tx, sealBox, {
      publicKey: operator.publicKey(),
      secret: operator.secret(),
    });
    const tenant = await createTenant(tx, {
      name,
      account: contract(),
      operatorKeyRef: ref,
      startLedger: 1_000,
    });
    await addMembership(tx, developer.id, tenant.id);
    return tenant;
  });
}

/** A business made at the command line, as there are now. */
async function byHand(): Promise<Tenant> {
  return db.tx((tx) =>
    createTenant(tx, { name: 'By hand', account: contract(), startLedger: 1_000 }),
  );
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => 'done',
    (error: { code?: string }) => error.code ?? String(error),
  );

describe('sign-in with a wallet', () => {
  it('lets a newcomer in with an invitation, and only once with each', async () => {
    const { code: invitation } = await createInvitation(db, { uses: 1, days: 7, note: 'friends' });
    const wallet = Keypair.random();
    const first = await signIn(wallet, invitation.toLowerCase().replace(/-/g, ' '));
    expect(first.created).toBe(true);
    expect(first.developer.address).toBe(wallet.publicKey());

    // Known now: no invitation needed.
    const again = await signIn(wallet);
    expect(again).toEqual({ developer: first.developer, created: false });

    // Used up.
    await expect(signIn(Keypair.random(), invitation)).rejects.toMatchObject({
      code: 'invitation_invalid',
    });
    await expect(signIn(Keypair.random())).rejects.toMatchObject({ code: 'invitation_required' });
    expect((await listInvitations(db))[0]).toMatchObject({ uses_left: 0, developers: 1 });
  });

  it('takes a challenge once, from the wallet that was asked, before it expires', async () => {
    const wallet = Keypair.random();
    const { code: invitation } = await createInvitation(db, { uses: 5, days: 1 });
    const { nonce, message } = await startSignIn(onboarding, wallet.publicKey());
    expect(message).toContain(wallet.publicKey());
    expect(message).toContain(nonce);

    // Another wallet's signature spends the challenge, and gets nobody in.
    await expect(
      finishSignIn(onboarding, {
        nonce,
        signature: Keypair.random().signMessage(message),
        invitation,
      }),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(
      finishSignIn(onboarding, { nonce, signature: wallet.signMessage(message), invitation }),
    ).rejects.toMatchObject({ code: 'unauthorized' });

    // One that has expired.
    const late = { nonce: randomBytes(24).toString('base64url'), at: new Date(Date.now() - 1_000) };
    const lateMessage = signInMessage(wallet.publicKey(), late.nonce, late.at);
    await owner.query(
      `INSERT INTO sign_in_challenges (nonce, address, message, expires_at) VALUES ($1, $2, $3, $4)`,
      [late.nonce, wallet.publicKey(), lateMessage, late.at],
    );
    await expect(
      finishSignIn(onboarding, {
        nonce: late.nonce,
        signature: wallet.signMessage(lateMessage),
        invitation,
      }),
    ).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('refuses what is not an account address', async () => {
    await expect(startSignIn(onboarding, `C${'A'.repeat(55)}`)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(startSignIn(onboarding, Keypair.random().secret())).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('keeps invitations and challenges as they were', async () => {
    const { id } = await createInvitation(db, { uses: 2, days: 1 });
    expect(await code(db.query('UPDATE invitations SET uses_left = 3 WHERE id = $1', [id]))).toBe(
      '23000',
    );
    expect(await code(db.query(`UPDATE invitations SET note = 'x' WHERE id = $1`, [id]))).toBe(
      '42501',
    );
    expect(
      await code(onboarding.query('UPDATE invitations SET uses_left = 3 WHERE id = $1', [id])),
    ).toBe('23000');
    const { nonce } = await startSignIn(onboarding, Keypair.random().publicKey());
    await db.query('UPDATE sign_in_challenges SET used_at = now() WHERE nonce = $1', [nonce]);
    expect(
      await code(
        db.query('UPDATE sign_in_challenges SET used_at = now() WHERE nonce = $1', [nonce]),
      ),
    ).toBe('23000');
  });
});

describe('businesses made for developers', () => {
  it('makes a business, keys and a webhook, and only its developer sees them', async () => {
    const ada = await newDeveloper();
    const bola = await newDeveloper();
    const shop = await hostedBusiness(ada, 'Ada shop');
    expect((await businessesOf(onboarding, ada.id)).map((b) => b.name)).toEqual(['Ada shop']);
    expect(await businessesOf(onboarding, bola.id)).toEqual([]);

    // Nothing is paid out of a pooled account that it has not: its customers approve payments.
    await expect(
      createBusinessKey(onboarding, ada.id, shop.id, {
        name: 'payouts',
        scopes: ['read', 'withdraw'],
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const { key } = await createBusinessKey(onboarding, ada.id, shop.id, {
      name: 'backend',
      scopes: ['read', 'write'],
    });
    expect(await authenticate(as('api'), key)).toMatchObject({ tenantId: shop.id });
    const keys = await businessKeys(onboarding, ada.id, shop.id);
    expect(keys.map((k) => k.name)).toEqual(['backend']);
    expect(await revokeBusinessKey(onboarding, ada.id, shop.id, keys[0]!.id)).toBe(true);
    expect(await authenticate(as('api'), key)).toBeNull();
    expect(await revokeBusinessKey(onboarding, ada.id, shop.id, keys[0]!.id)).toBe(false);
    expect(
      await code(
        onboarding.query('UPDATE api_keys SET revoked_at = NULL WHERE id = $1', [keys[0]!.id]),
      ),
    ).toBe('42501');
    expect(await revokeBusinessKey(onboarding, ada.id, shop.id, 'not-an-id')).toBe(false);

    const secret = await setBusinessWebhook(onboarding, webhookBox, ada.id, shop.id, {
      url: 'https://ada.example/hooks',
    });
    expect(await businessWebhook(onboarding, ada.id, shop.id)).toEqual({
      url: 'https://ada.example/hooks',
    });
    const rotated = await setBusinessWebhook(onboarding, webhookBox, ada.id, shop.id, {});
    const { secrets } = await webhookSecrets(as('webhooks'), webhookBox, shop.id);
    const encoded = secrets.map((s) => `whsec_${s.toString('base64url')}`);
    expect(encoded).toEqual([rotated, secret]);

    // Bola cannot reach it, by any way that onboarding has.
    for (const attempt of [
      () => businessKeys(onboarding, bola.id, shop.id),
      () => createBusinessKey(onboarding, bola.id, shop.id, { name: 'mine', scopes: ['read'] }),
      () => revokeBusinessKey(onboarding, bola.id, shop.id, keys[0]!.id),
      () => businessWebhook(onboarding, bola.id, shop.id),
      () =>
        setBusinessWebhook(onboarding, webhookBox, bola.id, shop.id, {
          url: 'https://bola.example',
        }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(
      await code(
        onboarding.query('SELECT hosted_set_webhook($1, $2, true, $3, $4, 24)', [
          shop.id,
          bola.id,
          'https://bola.example',
          Buffer.alloc(40),
        ]),
      ),
    ).toBe('42501');
  });

  it('kept the payout keys of businesses made before sealed: payouts open them, onboarding cannot', async () => {
    const ada = await newDeveloper();
    const shop = await formerBusiness(ada);
    const id = shop.operatorKeyRef!.replace(/^sealed:/, '');
    expect(await code(onboarding.query('SELECT sealed FROM operator_keys'))).toBe('42501');
    const opened = await openOperatorKey(as('withdrawals'), sealBox, id);
    expect(Keypair.fromSecret(opened.secret).publicKey()).toBe(opened.publicKey);
    await expect(
      openOperatorKey(as('withdrawals'), new SecretBox('33'.repeat(32)), id),
    ).rejects.toThrow();
  });

  it('signs payouts of a business made here before with its own key, but not on Mainnet', async () => {
    const shop = await formerBusiness(await newDeveloper());
    const ref = shop.operatorKeyRef!;
    const env = { OPERATOR_SEAL_KEY: '22'.repeat(32) };
    const signer = await resolveSigner(ref, Networks.TESTNET, env, as('withdrawals'));
    const id = ref.replace(/^sealed:/, '');
    const { publicKey } = await openOperatorKey(as('withdrawals'), sealBox, id);
    expect(StrKey.encodeEd25519PublicKey(await signer.publicKey())).toBe(publicKey);
    const message = randomBytes(32);
    expect(
      Keypair.fromPublicKey(publicKey).verify(message, Buffer.from(await signer.sign(message))),
    ).toBe(true);

    await expect(resolveSigner(ref, Networks.PUBLIC, env, as('withdrawals'))).rejects.toThrow(
      'on Mainnet',
    );
    await expect(
      resolveSigner(
        ref,
        Networks.PUBLIC,
        { ...env, ALLOW_SEALED_OPERATOR_KEY: 'true' },
        as('withdrawals'),
      ),
    ).resolves.toBeDefined();
    await expect(resolveSigner(ref, Networks.TESTNET, env)).rejects.toThrow('database');
    await expect(resolveSigner(ref, Networks.TESTNET, {}, as('withdrawals'))).rejects.toThrow(
      'OPERATOR_SEAL_KEY',
    );
    await expect(
      resolveSigner(
        ref,
        Networks.TESTNET,
        { OPERATOR_SEAL_KEY: '33'.repeat(32) },
        as('withdrawals'),
      ),
    ).rejects.toThrow();
    await expect(
      resolveSigner('sealed:x', Networks.TESTNET, env, as('withdrawals')),
    ).rejects.toThrow('sealed:<id>');
    // Nobody else reads it.
    for (const role of ['api', 'ingestor', 'reconciler', 'webhooks', 'onboarding'] as const) {
      await expect(resolveSigner(ref, Networks.TESTNET, env, as(role)), role).rejects.toMatchObject(
        {
          code: '42501',
        },
      );
    }
  });

  it('does not let onboarding near a business that it did not make', async () => {
    const ada = await newDeveloper();
    const other = await byHand();
    const shop = await hostedBusiness(ada);
    const former = await formerBusiness(ada);
    const denied = (sql: string, values: unknown[] = []) =>
      code(onboarding.tx((tx) => tx.query(sql, values)));

    // Keys, webhooks and memberships of a business made by hand.
    expect(
      await code(createApiKey(onboarding, { tenantId: other.id, name: 'x', scopes: ['read'] })),
    ).toBe('42501');
    const theirs = await createApiKey(db, { tenantId: other.id, name: 'theirs', scopes: ['read'] });
    expect(await denied('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [theirs.id])).toBe(
      '42501',
    );
    expect(
      await denied('SELECT hosted_revoke_api_key($1, $2, $3)', [other.id, ada.id, theirs.id]),
    ).toBe('42501');
    expect(
      await denied('INSERT INTO memberships (tenant_id, developer_id) VALUES ($1, $2)', [
        other.id,
        ada.id,
      ]),
    ).toBe('42501');

    // Its books and its reading.
    expect(
      await denied(`UPDATE ingest_cursor SET ledger_seq = ledger_seq + 1000 WHERE tenant_id = $1`, [
        other.id,
      ]),
    ).toBe('42501');
    expect(
      await denied(`UPDATE ingest_cursor SET ledger_seq = ledger_seq + 1000 WHERE tenant_id = $1`, [
        former.id,
      ]),
    ).toBe('42501');
    expect(
      await code(
        onboarding.tx((tx) =>
          createAsset(tx, {
            tenantId: shop.id,
            contract: contract(),
            code: 'EURC',
            issuer: Keypair.random().publicKey(),
            decimals: 7,
            openingBalance: 0n,
            openingLedger: 1_000,
            actor: developerActor(ada.id),
          }),
        ),
      ),
    ).toBe('42501');

    // A business without a payout key made for it now.
    expect(
      await code(
        onboarding.tx((tx) =>
          createTenant(tx, {
            name: 'Sneaky',
            account: contract(),
            operatorKeyRef: 'local:OPERATOR_SECRET_KEY',
            startLedger: 1_000,
            actor: developerActor(ada.id),
          }),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        onboarding.tx((tx) =>
          createTenant(tx, {
            name: 'Sneaky',
            account: contract(),
            operatorKeyRef: former.operatorKeyRef!,
            startLedger: 1_000,
            actor: developerActor(ada.id),
          }),
        ),
      ),
    ).toBe('42501');

    // What it says it did.
    expect(
      await denied(
        `INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, 'system', 'tenant.created')`,
        [shop.id],
      ),
    ).toBe('42501');
    expect(
      await denied(
        `INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, $2, 'withdrawals.resumed')`,
        [shop.id, developerActor(ada.id)],
      ),
    ).toBe('42501');
    expect(
      await denied(
        `INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, $2, 'api_key.created')`,
        [other.id, developerActor(ada.id)],
      ),
    ).toBe('42501');
  });

  it('cannot read secrets, nor write anything that moves money', async () => {
    for (const sql of [
      'SELECT webhook_secret FROM tenants',
      'SELECT webhook_secret_prev FROM tenants',
      'SELECT nonce_key FROM tenants',
      'SELECT hash FROM api_keys',
      'SELECT sealed FROM operator_keys',
      'SELECT * FROM ledger_entries',
      'SELECT * FROM withdrawals',
      'SELECT * FROM idempotency_keys',
      'UPDATE tenants SET webhook_url = NULL',
      'UPDATE tenants SET operator_key_ref = NULL',
      'UPDATE tenants SET withdrawals_paused_at = NULL, withdrawals_paused_reason = NULL',
      `INSERT INTO outbox (tenant_id, event_id, event_type, payload) VALUES (gen_random_uuid(), 'x', 'deposit.credited', '{}')`,
      `INSERT INTO ledger_entries (tenant_id) VALUES (gen_random_uuid())`,
      `INSERT INTO invitations (id, code_hash, uses_left, expires_at) VALUES (gen_random_uuid(), sha256('x'), 9, now())`,
    ]) {
      expect(await code(onboarding.query(sql)), sql).toBe('42501');
    }
  });

  it('does not take a business that somebody runs for one that it is making', async () => {
    const ada = await newDeveloper();
    const shop = await formerBusiness(ada);
    // Setting its webhook writes its row in this transaction: that does not make it new.
    const after = (sql: string, values: unknown[]) =>
      code(
        onboarding.tx(async (tx) => {
          await tx.query('SELECT hosted_set_webhook($1, $2, true, $3, $4, 24)', [
            shop.id,
            ada.id,
            'https://ada.example/hooks',
            webhookBox.seal(randomBytes(32), `webhook-secret:${shop.id}`),
          ]);
          await tx.query(sql, values);
        }),
      );
    expect(await after('SELECT 1', [])).toBe('done');
    expect(
      await after('UPDATE ingest_cursor SET ledger_seq = ledger_seq + 1000 WHERE tenant_id = $1', [
        shop.id,
      ]),
    ).toBe('42501');
    expect(
      await after(
        `INSERT INTO ledger_accounts (id, tenant_id, asset_id, kind)
         SELECT gen_random_uuid(), tenant_id, id, 'world' FROM assets WHERE tenant_id = $1 LIMIT 1`,
        [shop.id],
      ),
    ).toBe('42501');
    expect(
      await after(
        `INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, $2, 'tenant.created')`,
        [shop.id, 'developer:00000000-0000-0000-0000-000000000000'],
      ),
    ).toBe('done'); // (what it says is about a business that it runs: that, it may say)
  });

  it('makes businesses without a pooled account or a payout key, and webhooks over https only', async () => {
    const ada = await newDeveloper();
    const shop = await hostedBusiness(ada);
    expect(shop).toMatchObject({ account: null, operatorKeyRef: null });
    expect(hasPool(shop)).toBe(false);
    // Nothing of a pooled account to read; but its customers have numbers, as everywhere.
    for (const [table, rowsOf] of [
      ['deposit_id_counters', 1],
      ['ingest_cursor', 0],
    ] as const) {
      const { rowCount } = await owner.query(`SELECT 1 FROM ${table} WHERE tenant_id = $1`, [
        shop.id,
      ]);
      expect(rowCount, table).toBe(rowsOf);
    }
    // A pooled account, or a payout key, onboarding makes no more.
    const operator = Keypair.random();
    expect(
      await code(
        storeOperatorKey(onboarding, sealBox, {
          publicKey: operator.publicKey(),
          secret: operator.secret(),
        }),
      ),
    ).toBe('42501');
    expect(
      await code(
        onboarding.tx((tx) =>
          createTenant(tx, {
            name: 'Pooled',
            account: contract(),
            startLedger: 1_000,
            actor: developerActor(ada.id),
          }),
        ),
      ),
    ).toBe('42501');
    // Nor does anybody give a business a payout key without a pooled account to pay out of.
    expect(
      await code(
        owner.query(
          `INSERT INTO tenants (id, name, operator_key_ref, nonce_key)
           VALUES (gen_random_uuid(), 'Keyed', 'local:X', $1)`,
          [randomBytes(32)],
        ),
      ),
    ).toBe('23514');
    for (const url of ['http://ada.example/hooks', 'ftp://ada.example', 'https://a@b.example/']) {
      expect(
        await code(setBusinessWebhook(onboarding, webhookBox, ada.id, shop.id, { url })),
        url,
      ).toBe('23514');
    }
    // No webhook at all is fine.
    await setBusinessWebhook(onboarding, webhookBox, ada.id, shop.id, { url: null });
    expect(await businessWebhook(onboarding, ada.id, shop.id)).toEqual({ url: null });
  });

  it('leaves the tokens that nobody listed of other businesses alone', async () => {
    const other = await byHand();
    await owner.query(
      `INSERT INTO unlisted_tokens (tenant_id, token_c, events, first_ledger, last_ledger,
                                    last_event_id, last_tx_hash)
       VALUES ($1, $2, 1, 1000, 1000, 'e', 'h')`,
      [other.id, contract()],
    );
    expect(
      await code(onboarding.query('DELETE FROM unlisted_tokens WHERE tenant_id = $1', [other.id])),
    ).toBe('42501');
  });

  it('lets challenges go an hour after they ran out, and not before', async () => {
    const fresh = await startSignIn(onboarding, Keypair.random().publicKey());
    for (const ago of ['2 hours', '30 minutes']) {
      await owner.query(
        `INSERT INTO sign_in_challenges (nonce, address, message, expires_at)
         VALUES ($1, $2, 'x', now() - $3::interval)`,
        [randomBytes(24).toString('base64url'), Keypair.random().publicKey(), ago],
      );
    }
    expect(await pruneChallenges(onboarding)).toBe(1);
    expect(
      await code(
        onboarding.query('DELETE FROM sign_in_challenges WHERE nonce = $1', [fresh.nonce]),
      ),
    ).toBe('23000');
    expect(await code(onboarding.query('TRUNCATE sign_in_challenges'))).toBe('42501');
  });

  it('can call nothing that everybody cannot, but what sets a webhook or revokes a key', async () => {
    const { rows } = await owner.query<{ name: string }>(
      `SELECT p.oid::regprocedure::text AS name FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND has_function_privilege('muxledger_onboarding', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
        ORDER BY 1`,
    );
    expect(rows.map((r) => r.name)).toEqual([
      'hosted_revoke_api_key(uuid,uuid,uuid)',
      'hosted_set_webhook(uuid,uuid,boolean,text,bytea,integer)',
    ]);
  });

  it('makes businesses that the API serves as any other', async () => {
    const ada = await newDeveloper();
    const shop = await hostedBusiness(ada);
    const { key } = await createBusinessKey(onboarding, ada.id, shop.id, {
      name: 'backend',
      scopes: ['read', 'write'],
    });
    const found = await authenticate(as('api'), key);
    expect(found).toMatchObject({ tenantId: shop.id, scopes: ['read', 'write'] });
    // Accounts that its customers hold, and no pooled customers.
    const account = await as('api').tx((tx) => createCustomerAccount(tx, shop.id, 'order-1'));
    expect(account).toMatchObject({ externalRef: 'order-1', kind: null });
    expect(await code(as('api').tx((tx) => createCustomer(tx, shop.id, 'order-1')))).toBe(
      'no_pooled_account',
    );
  });
});

describe('requests for an invitation', () => {
  const ask = (email = 'ada@example.com', extra: { address?: string } = {}) =>
    requestAccess(onboarding, { name: 'Ada', email, project: 'Payouts for a game', ...extra });

  it('are kept once per address while they wait, and decided once', async () => {
    await ask();
    await ask('ADA@example.com'); // the same, asking again
    const open = await listAccessRequests(onboarding);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ name: 'Ada', email: 'ada@example.com', decision: null });

    const admin = await newDeveloper();
    const approved = await decideAccessRequest(onboarding, {
      id: open[0]!.id,
      approve: true,
      actor: developerActor(admin.id),
    });
    expect(approved.code).toMatch(/^MUX(-[A-Z2-9]{4}){4}$/);
    expect(approved.request).toMatchObject({
      decision: 'approved',
      decidedBy: developerActor(admin.id),
    });
    await expect(
      decideAccessRequest(onboarding, { id: open[0]!.id, approve: false, actor: 'x' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await listAccessRequests(onboarding)).toEqual([]);
    expect((await listAccessRequests(onboarding, { decided: true })).map((r) => r.id)).toEqual([
      open[0]!.id,
    ]);

    // The code lets one wallet in, once.
    const wallet = Keypair.random();
    expect((await signIn(wallet, approved.code)).created).toBe(true);
    await expect(signIn(Keypair.random(), approved.code)).rejects.toMatchObject({
      code: 'invitation_invalid',
    });

    // Asking again, after a decision, is a new request.
    await ask();
    const again = await listAccessRequests(onboarding);
    expect(again).toHaveLength(1);
    const declined = await decideAccessRequest(onboarding, {
      id: again[0]!.id,
      approve: false,
      actor: developerActor(admin.id),
    });
    expect(declined).toMatchObject({ code: null, request: { decision: 'declined' } });
  });

  it('refuse what is not a request', async () => {
    for (const params of [
      { name: '', email: 'a@b.co', project: 'x' },
      { name: 'x'.repeat(101), email: 'a@b.co', project: 'x' },
      { name: 'A', email: 'not an address', project: 'x' },
      { name: 'A', email: 'a@b', project: 'x' },
      { name: 'A', email: 'a@b.co', project: '  ' },
      { name: 'A', email: 'a@b.co', project: 'x'.repeat(1_001) },
      { name: 'A', email: 'a@b.co', project: 'x', address: 'GABC' },
    ]) {
      await expect(requestAccess(onboarding, params), JSON.stringify(params)).rejects.toMatchObject(
        {
          code: 'invalid_request',
        },
      );
    }
    await expect(
      decideAccessRequest(onboarding, { id: 'nope', approve: true, actor: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await ask('ada@example.com', { address: Keypair.random().publicKey() });
    expect((await listAccessRequests(onboarding))[0]!.address).toMatch(/^G/);
  });

  it('are kept from onboarding but for what it is for', async () => {
    await ask();
    const [request] = await listAccessRequests(onboarding);
    for (const sql of [
      'DELETE FROM access_requests',
      `UPDATE access_requests SET email = 'eve@example.com'`,
      'TRUNCATE access_requests',
    ]) {
      expect(await code(onboarding.query(sql)), sql).toBe('42501');
    }
    // Invitations that it makes: for one developer, for a month at most.
    const invite = (uses: number, days: number) =>
      code(
        onboarding.query(
          `INSERT INTO invitations (id, code_hash, uses_left, expires_at)
           VALUES (gen_random_uuid(), sha256(gen_random_uuid()::text::bytea), $1,
                   now() + make_interval(days => $2))`,
          [uses, days],
        ),
      );
    expect(await invite(1, 14)).toBe('done');
    expect(await invite(2, 14)).toBe('42501');
    expect(await invite(1, 60)).toBe('42501');
    // What was asked stays as it was asked; whoever runs the server can delete it.
    for (const who of [db, owner]) {
      expect(await code(who.query(`UPDATE access_requests SET email = 'eve@example.com'`))).toBe(
        who === db ? '42501' : '23000',
      );
    }
    expect(await forgetAccessRequest(db, request!.id)).toBe(true);
    expect(await listAccessRequests(db)).toEqual([]);
  });
});
