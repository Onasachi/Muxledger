import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  authenticate,
  createInvitation,
  type Database,
  type Developer,
  SecretBox,
  webhookSecrets,
} from '@muxledger/core';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { type MakeBusiness, recordBusiness } from '../../apps/muxledger/src/onboarding/business.js';
import { hostedAssets, TESTNET_USDC_ISSUER } from '../../apps/muxledger/src/onboarding/config.js';
import {
  buildOnboardingServer,
  issueSession,
  type OnboardingServer,
} from '../../apps/muxledger/src/onboarding/server.js';
import { createDatabase, type RoleName } from '../helpers/db.js';

const TOKEN = 't'.repeat(40);
const SESSION_SECRET = 's'.repeat(40);
const webhookBox = new SecretBox('11'.repeat(32));
const sealBox = new SecretBox('22'.repeat(32));
/** Reads and decides requests for an invitation. */
const adminWallet = Keypair.random();
const assets = hostedAssets(
  `native=1000000000/10000000000,USDC:${TESTNET_USDC_ISSUER}=1000000000/10000000000`,
  Networks.TESTNET,
);

let db: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;
let app: OnboardingServer;
/** Accounts the chain would have deployed. */
let deployed: string[];

beforeEach(async () => {
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
  deployed = [];
  const onboarding = as('onboarding');
  // As businessMaker, without the chain.
  const makeBusiness: MakeBusiness = (developer, name) => {
    const account = StrKey.encodeContract(randomBytes(32));
    deployed.push(account);
    return recordBusiness(onboarding, sealBox, {
      developer,
      name,
      account,
      operator: Keypair.random(),
      startLedger: 1_000,
      assets,
    });
  };
  app = await buildOnboardingServer({
    db: onboarding,
    logger: pino({ level: 'silent' }),
    token: TOKEN,
    sessionSecret: SESSION_SECRET,
    webhookBox,
    makeBusiness,
    assets,
    maxKeys: 3,
    admins: [adminWallet.publicKey()],
  });
});
afterEach(async () => {
  await app.close();
  await drop();
});

/** As the dashboard calls it: with its token, for whoever uses it. */
async function call(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  options: { body?: unknown; session?: string; token?: string | null; ip?: string } = {},
) {
  const headers: Record<string, string> = { 'x-client-ip': options.ip ?? '203.0.113.7' };
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? TOKEN}`;
  if (options.session) headers['x-developer-session'] = options.session;
  const response = await app.inject({
    method,
    url,
    headers,
    ...(options.body !== undefined && { payload: options.body as object }),
  });
  // (Whatever the JSON says: the expectations check it.)
  return { status: response.statusCode, body: response.json() };
}

async function signIn(
  wallet: Keypair,
  invitation?: string,
  encode: (signature: Buffer) => string = (s) => s.toString('base64'),
  // (The SDK signs into a plain Uint8Array.)
) {
  const challenge = await call('POST', '/v1/sign-in/challenge', {
    body: { address: wallet.publicKey() },
  });
  expect(challenge.status).toBe(200);
  return call('POST', '/v1/sign-in', {
    body: {
      nonce: challenge.body.nonce,
      signature: encode(Buffer.from(wallet.signMessage(challenge.body.message))),
      ...(invitation !== undefined && { invitation }),
    },
  });
}

/** A developer who signed up, and their session. */
async function developer(): Promise<{ wallet: Keypair; session: string; developer: Developer }> {
  const { code } = await createInvitation(db, { uses: 1, days: 1 });
  const wallet = Keypair.random();
  const { status, body } = await signIn(wallet, code);
  expect(status).toBe(200);
  return { wallet, session: body.session, developer: body.developer };
}

describe('the onboarding server', () => {
  it('answers the dashboard only', async () => {
    expect((await call('GET', '/healthz', { token: null })).status).toBe(200);
    for (const token of [null, 'nope', `${TOKEN}x`]) {
      const { status, body } = await call('POST', '/v1/sign-in/challenge', {
        token,
        body: { address: Keypair.random().publicKey() },
      });
      expect(status).toBe(401);
      expect(body.error.code).toBe('unauthorized');
    }
  });

  it('signs a developer in with a wallet and an invitation, then without one', async () => {
    const { code } = await createInvitation(db, { uses: 1, days: 1 });
    const wallet = Keypair.random();
    const none = await signIn(wallet);
    expect(none.status).toBe(403);
    expect(none.body.error.code).toBe('invitation_required');

    const first = await signIn(wallet, code, (s) => s.toString('hex'));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ created: true, developer: { address: wallet.publicKey() } });
    const again = await signIn(wallet);
    expect(again.body).toMatchObject({ created: false, developer: first.body.developer });

    const me = await call('GET', '/v1/me', { session: again.body.session });
    expect(me.body.developer).toEqual(first.body.developer);
  });

  it('refuses a signature of somebody else, or one that is none', async () => {
    const wallet = Keypair.random();
    const challenge = await call('POST', '/v1/sign-in/challenge', {
      body: { address: wallet.publicKey() },
    });
    const forged = await call('POST', '/v1/sign-in', {
      body: {
        nonce: challenge.body.nonce,
        signature: Buffer.from(Keypair.random().signMessage(challenge.body.message)).toString(
          'base64',
        ),
      },
    });
    expect(forged.status).toBe(401);
    const garbage = await call('POST', '/v1/sign-in', {
      body: { nonce: challenge.body.nonce, signature: 'not a signature' },
    });
    expect(garbage.status).toBe(400);
    const bad = await call('POST', '/v1/sign-in/challenge', { body: { address: 'GABC' } });
    expect(bad.status).toBe(400);
  });

  it('takes no session that it did not make, or that has expired', async () => {
    const { session, developer: dev } = await developer();
    expect((await call('GET', '/v1/businesses', { session })).status).toBe(200);
    const secret = createHash('sha256').update(`onboarding:${SESSION_SECRET}`).digest();
    const other = createHash('sha256').update('onboarding:another secret').digest();
    const [payload] = session.split('.');
    for (const forged of [
      undefined,
      'x',
      `${payload}.`,
      `${payload}.${'A'.repeat(43)}`,
      issueSession(other, dev.id, new Date(Date.now() + 60_000)),
      issueSession(secret, dev.id, new Date(Date.now() - 1_000)),
      issueSession(secret, '00000000-0000-4000-8000-000000000000', new Date(Date.now() + 60_000)),
    ]) {
      const { status } = await call('GET', '/v1/businesses', { session: forged });
      expect(status, String(forged)).toBe(401);
    }
  });

  it('makes businesses, keys and webhooks for their developer, and for nobody else', async () => {
    const ada = await developer();
    const bola = await developer();

    const made = await call('POST', '/v1/businesses', {
      session: ada.session,
      body: { name: '  Ada shop ' },
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: 'Ada shop', account: deployed[0] });
    expect(made.body.assets.map((a: { code: string }) => a.code)).toEqual(['USDC', 'XLM']);
    expect(made.body.assets[1].payout_limits).toEqual({
      per_payout: '1000000000',
      per_window: '10000000000',
      window_seconds: 86_400,
    });
    expect(made.body.payout_key).toMatch(/^G[A-Z2-7]{55}$/);
    const id = made.body.id as string;

    const listed = await call('GET', '/v1/businesses', { session: ada.session });
    expect(listed.body.data.map((b: { id: string }) => b.id)).toEqual([id]);
    expect((await call('GET', '/v1/businesses', { session: bola.session })).body.data).toEqual([]);

    // Keys: shown once, listed, revoked.
    const key = await call('POST', `/v1/businesses/${id}/keys`, {
      session: ada.session,
      body: { name: 'backend', scopes: ['read', 'write'], expires_in_days: 30 },
    });
    expect(key.status).toBe(201);
    expect(await authenticate(as('api'), key.body.key)).toMatchObject({ tenantId: id });
    const keys = await call('GET', `/v1/businesses/${id}/keys`, { session: ada.session });
    expect(keys.body.data).toHaveLength(1);
    expect(JSON.stringify(keys.body)).not.toContain(key.body.key);
    const revoked = await call('DELETE', `/v1/businesses/${id}/keys/${key.body.id}`, {
      session: ada.session,
    });
    expect(revoked.body).toEqual({ revoked: true });
    expect(await authenticate(as('api'), key.body.key)).toBeNull();

    // The dashboard's own key: everything, for a while.
    const dashboard = await call('POST', `/v1/businesses/${id}/dashboard-key`, {
      session: ada.session,
    });
    const found = await authenticate(as('api'), dashboard.body.key);
    expect(found).toMatchObject({ tenantId: id, scopes: ['read', 'write', 'withdraw'] });
    expect(new Date(dashboard.body.expires_at).getTime()).toBeLessThan(Date.now() + 9 * 3_600_000);

    // A webhook, over https, to where the internet can reach.
    for (const url of [
      'http://1.1.1.1/hook',
      'https://127.0.0.1/hook',
      'https://10.1.2.3/hook',
      'https://[::1]/hook',
      'https://localhost/hook',
      'https://postgres/hook',
      'https://169.254.169.254/latest',
      'https://does-not-exist.invalid/hook',
    ]) {
      const { status, body } = await call('PUT', `/v1/businesses/${id}/webhook`, {
        session: ada.session,
        body: { url },
      });
      expect(status, url).toBe(400);
      expect(body.error.code, url).toBe('invalid_request');
    }
    const set = await call('PUT', `/v1/businesses/${id}/webhook`, {
      session: ada.session,
      body: { url: 'https://1.1.1.1/muxledger' },
    });
    expect(set.status).toBe(200);
    expect(set.body.secret).toMatch(/^whsec_/);
    const rotated = await call('POST', `/v1/businesses/${id}/webhook/rotate`, {
      session: ada.session,
      body: { overlap_hours: 1 },
    });
    const { url, secrets } = await webhookSecrets(as('webhooks'), webhookBox, id);
    expect(url).toBe('https://1.1.1.1/muxledger');
    expect(secrets.map((s) => `whsec_${s.toString('base64url')}`)).toEqual([
      rotated.body.secret,
      set.body.secret,
    ]);
    const detail = await call('GET', `/v1/businesses/${id}`, { session: ada.session });
    expect(detail.body).toMatchObject({ id, webhook_url: 'https://1.1.1.1/muxledger' });

    // Bola reaches none of it.
    for (const [method, path, body] of [
      ['GET', `/v1/businesses/${id}`, undefined],
      ['GET', `/v1/businesses/${id}/keys`, undefined],
      ['POST', `/v1/businesses/${id}/keys`, { name: 'mine', scopes: ['withdraw'] }],
      ['DELETE', `/v1/businesses/${id}/keys/${key.body.id}`, undefined],
      ['POST', `/v1/businesses/${id}/dashboard-key`, undefined],
      ['GET', `/v1/businesses/${id}/webhook`, undefined],
      ['PUT', `/v1/businesses/${id}/webhook`, { url: 'https://8.8.8.8/' }],
      ['POST', `/v1/businesses/${id}/webhook/rotate`, {}],
    ] as const) {
      const { status } = await call(method, path, { session: bola.session, body });
      expect(status, `${method} ${path}`).toBe(404);
    }
  });

  it('keeps to its limits', async () => {
    const ada = await developer();
    const made = await call('POST', '/v1/businesses', {
      session: ada.session,
      body: { name: 'A' },
    });
    const id = made.body.id as string;
    for (let i = 0; i < 3; i++) {
      const { status } = await call('POST', `/v1/businesses/${id}/keys`, {
        session: ada.session,
        body: { name: `key ${i}`, scopes: ['read'] },
      });
      expect(status).toBe(201);
    }
    const fourth = await call('POST', `/v1/businesses/${id}/keys`, {
      session: ada.session,
      body: { name: 'one more', scopes: ['read'] },
    });
    expect(fourth.status).toBe(409);
    expect(fourth.body.error.code).toBe('limit_reached');
    // The dashboard's keys do not count, and nobody else may name one so.
    expect(
      (await call('POST', `/v1/businesses/${id}/dashboard-key`, { session: ada.session })).status,
    ).toBe(200);
    const named = await call('POST', `/v1/businesses/${id}/keys`, {
      session: ada.session,
      body: { name: 'Dashboard session', scopes: ['read'] },
    });
    expect(named.status).toBe(400);
    for (const body of [
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['admin'] },
      { name: 'x', scopes: ['read', 'read'] },
      { name: '', scopes: ['read'] },
      { name: 'x', scopes: ['read'], expires_in_days: 0 },
    ]) {
      const { status } = await call('POST', `/v1/businesses/${id}/keys`, {
        session: ada.session,
        body,
      });
      expect(status, JSON.stringify(body)).toBe(400);
    }

    // Challenges: ten a minute from one address.
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push(
        (
          await call('POST', '/v1/sign-in/challenge', {
            ip: '198.51.100.9',
            body: { address: Keypair.random().publicKey() },
          })
        ).status,
      );
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('takes requests for a code from anybody, and answers each the same', async () => {
    const ask = (body: object, ip = '203.0.113.20') =>
      call('POST', '/v1/access-requests', { body, ip });
    const request = { name: 'Ada', email: 'ada@example.com', project: 'Payouts for a game' };
    expect(await ask(request)).toEqual({ status: 202, body: { received: true } });
    // Again, as somebody who asked before or as somebody else: the same answer.
    expect(await ask({ ...request, email: 'ADA@example.com' })).toEqual({
      status: 202,
      body: { received: true },
    });
    // (Refused ones count too, so each comes from an address of its own.)
    for (const [i, body] of [
      { ...request, email: 'nobody' },
      { ...request, project: '' },
      { ...request, name: 'x'.repeat(101) },
      { ...request, address: 'GABC' },
      { name: 'Ada', email: 'ada@example.com' },
    ].entries()) {
      expect((await ask(body, `203.0.113.${40 + i}`)).status, JSON.stringify(body)).toBe(400);
    }
    // Five an hour from one address.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await ask({ ...request, email: `dev${i}@example.com` }, '198.51.100.30')).status,
      );
    }
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    // Nobody signed in to say so.
    expect((await call('POST', '/v1/access-requests', { token: null, body: request })).status).toBe(
      401,
    );
  });

  it('shows requests to its admins only, who approve or decline them', async () => {
    await call('POST', '/v1/access-requests', {
      body: { name: 'Ada', email: 'ada@example.com', project: 'Payouts for a game' },
    });
    await call('POST', '/v1/access-requests', {
      body: { name: 'Eve', email: 'eve@example.com', project: 'Spam' },
    });
    const somebody = await developer();
    const { code } = await createInvitation(db, { uses: 1, days: 1 });
    const admin = await signIn(adminWallet, code);
    expect(admin.body).toMatchObject({ created: true, admin: true });
    expect((await call('GET', '/v1/me', { session: somebody.session })).body.admin).toBe(false);
    expect((await call('GET', '/v1/me', { session: admin.body.session })).body.admin).toBe(true);

    // To anybody else, there is nothing here.
    for (const [method, path] of [
      ['GET', '/v1/admin/access-requests'],
      ['POST', `/v1/admin/access-requests/${randomUUID()}/approve`],
      ['POST', `/v1/admin/access-requests/${randomUUID()}/decline`],
    ] as const) {
      expect((await call(method, path, { session: somebody.session })).status).toBe(404);
      expect((await call(method, path)).status).toBe(401);
    }

    const open = await call('GET', '/v1/admin/access-requests', { session: admin.body.session });
    expect(open.body.data.map((r: { name: string }) => r.name)).toEqual(['Ada', 'Eve']);
    const [ada, eve] = open.body.data as { id: string }[];
    const approved = await call('POST', `/v1/admin/access-requests/${ada!.id}/approve`, {
      session: admin.body.session,
    });
    expect(approved.body).toMatchObject({ decision: 'approved', email: 'ada@example.com' });
    expect(approved.body.code).toMatch(/^MUX-/);
    const declined = await call('POST', `/v1/admin/access-requests/${eve!.id}/decline`, {
      session: admin.body.session,
    });
    expect(declined.body).toMatchObject({ decision: 'declined' });
    expect(declined.body.code).toBeUndefined();
    const again = await call('POST', `/v1/admin/access-requests/${ada!.id}/decline`, {
      session: admin.body.session,
    });
    expect(again.status).toBe(400);
    const decided = await call('GET', '/v1/admin/access-requests?status=decided', {
      session: admin.body.session,
    });
    expect(decided.body.data.map((r: { name: string }) => r.name).sort()).toEqual(['Ada', 'Eve']);
    expect(
      (await call('GET', '/v1/admin/access-requests', { session: admin.body.session })).body.data,
    ).toEqual([]);

    // Ada signs in with her code, once.
    const ada2 = await signIn(Keypair.random(), approved.body.code);
    expect(ada2.body).toMatchObject({ created: true, admin: false });
  });
});
