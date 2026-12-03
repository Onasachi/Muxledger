import { randomBytes } from 'node:crypto';
import { buildServer } from '@muxledger/api';
import { createApiKey, createAsset, createTenant, type Database } from '@muxledger/core';
import { simulateRead } from '@muxledger/stellar';
import { Address, Keypair, StrKey, scValToNative, TransactionBuilder } from '@stellar/stellar-sdk';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { SigningDesk } from '../../apps/muxledger/src/sign/desk.js';
import { buildSignServer } from '../../apps/muxledger/src/sign/server.js';
import { artifacts, Chain, type TestAsset } from '../helpers/chain.js';
import { createDatabase } from '../helpers/db.js';
import { SIGNING_DOMAIN, TestPasskey } from '../helpers/passkey.js';

/**
 * Accounts that only their customers control, end to end on the network: a business asks through
 * the API, the customer does their part on the signing page (here, what the page sends the signing
 * service), and nothing moves without them.
 */

const PAGE = `https://${SIGNING_DOMAIN}/`;
const SIGN_TOKEN = randomBytes(32).toString('hex');
const logger = pino({ level: 'silent' });

let chain: Chain;
let usd: TestAsset;
let owner: Database;
let drop: () => Promise<void>;
let api: Awaited<ReturnType<typeof buildServer>>;
let sign: Awaited<ReturnType<typeof buildSignServer>>;
let key: string;
let tenantId: string;

beforeAll(async () => {
  chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
  usd = await chain.issueAsset('USDC');
  const database = await createDatabase(inject('databaseUrl'));
  owner = database.owner;
  drop = database.drop;
  const tenant = await owner.tx(async (tx) => {
    const made = await createTenant(tx, {
      name: 'Acme',
      account: StrKey.encodeContract(randomBytes(32)),
      startLedger: 1,
    });
    await createAsset(tx, {
      tenantId: made.id,
      contract: usd.contract,
      code: 'USDC',
      issuer: usd.issuer.publicKey(),
      decimals: 7,
      openingBalance: 0n,
      openingLedger: 1,
    });
    return made;
  });
  tenantId = tenant.id;
  ({ key } = await createApiKey(owner, {
    tenantId,
    name: 'test',
    scopes: ['read', 'write'],
  }));
  api = await buildServer({
    db: database.as('api'),
    networkPassphrase: chain.networkPassphrase,
    logger,
    signingPageUrl: PAGE,
  });
  const desk = new SigningDesk({
    db: database.as('sign'),
    rpc: chain.rpc,
    networkPassphrase: chain.networkPassphrase,
    // Pays for everything, and has no say over any account.
    sponsor: await chain.fundedAccount(),
    wasm: artifacts(),
    page: { domain: SIGNING_DOMAIN, origins: [`https://${SIGNING_DOMAIN}`] },
    logger,
  });
  sign = await buildSignServer({ desk, logger, token: SIGN_TOKEN });
}, 900_000);

afterAll(async () => {
  await api?.close();
  await sign?.close();
  await drop?.();
});

/** As the business's server calls the API. */
async function business(method: 'GET' | 'POST', url: string, body?: object, idem?: string) {
  const response = await api.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${key}`,
      ...(method === 'POST' && { 'idempotency-key': idem ?? randomBytes(8).toString('hex') }),
    },
    ...(body && { payload: body }),
  });
  return { status: response.statusCode, body: response.json(), headers: response.headers };
}

/** As the signing page calls the signing service, for a customer. */
async function page(path: string, body: object) {
  const response = await sign.inject({
    method: 'POST',
    url: `/v1/${path}`,
    headers: { authorization: `Bearer ${SIGN_TOKEN}` },
    payload: body,
  });
  return { status: response.statusCode, body: response.json() };
}

const tokenOf = (url: string) => {
  expect(url.startsWith(`${PAGE}s/`)).toBe(true);
  return url.slice(`${PAGE}s/`.length);
};
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const balance = async (of: string) =>
  scValToNative(
    (
      await simulateRead(chain.rpc, chain.networkPassphrase, {
        contract: usd.contract,
        method: 'balance',
        args: [new Address(of).toScVal()],
      })
    ).value,
  ) as bigint;

/** Makes the account with a passkey, on the signing page. */
async function makeWithPasskey(token: string, passkey: TestPasskey) {
  const begun = await page('passkey/begin', { token });
  expect(begun.status).toBe(200);
  expect(begun.body.rp.id).toBe(SIGNING_DOMAIN);
  const made = passkey.register(Buffer.from(begun.body.challenge, 'base64url'));
  return page('passkey/finish', {
    token,
    credential_id: b64(made.credentialId),
    client_data_json: b64(made.clientDataJSON),
    authenticator_data: b64(made.authenticatorData),
    public_key: b64(made.publicKey),
  });
}

/** Approves what is asked, with a passkey, on the signing page. */
async function approveWith(
  token: string,
  passkey: TestPasskey,
  options: { domain?: string; challenge?: Buffer } = {},
) {
  const begun = await page('approve/begin', { token });
  expect(begun.status, JSON.stringify(begun.body)).toBe(200);
  expect(begun.body.method).toBe('passkey');
  const challenge = options.challenge ?? Buffer.from(begun.body.challenge, 'base64url');
  const answer = passkey.assert(challenge, options.domain);
  return page('approve/finish', {
    token,
    passkey: {
      credential_id: b64(answer.credentialId),
      client_data_json: b64(answer.clientDataJSON),
      authenticator_data: b64(answer.authenticatorData),
      signature: b64(answer.signature),
    },
  });
}

async function askPayment(accountId: string, amount: bigint, destination: string) {
  const asked = await business('POST', `/v1/accounts/${accountId}/payments`, {
    asset: usd.contract,
    amount: amount.toString(),
    destination,
    return_url: 'https://acme.example/paid',
  });
  expect(asked.status, JSON.stringify(asked.body)).toBe(201);
  return asked.body as { payment_id: string; url: string; status: string };
}

describe('an account that a customer makes with a passkey', () => {
  it('is theirs alone: only their passkeys move its money', async () => {
    // The business asks for it.
    const idem = randomBytes(8).toString('hex');
    const asked = await business(
      'POST',
      '/v1/accounts',
      { external_ref: 'ada', return_url: 'https://acme.example/welcome' },
      idem,
    );
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body.account).toMatchObject({ status: 'waiting_for_customer', address: null });
    const setUpToken = tokenOf(asked.body.set_up.url);
    // The link is given once: what is kept to answer again has none.
    const again = await business(
      'POST',
      '/v1/accounts',
      { external_ref: 'ada', return_url: 'https://acme.example/welcome' },
      idem,
    );
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.set_up.url).toBeNull();
    const accountId = asked.body.account.account_id as string;

    // The customer opens it, and makes the account with a passkey.
    const seen = await page('view', { token: setUpToken });
    expect(seen.body).toMatchObject({ kind: 'set_up', status: 'waiting', business: 'Acme' });
    const phone = new TestPasskey();
    const made = await makeWithPasskey(setUpToken, phone);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body.view).toMatchObject({
      status: 'confirmed',
      account: { kind: 'passkey', devices: 1 },
    });
    const address = made.body.view.account.address as string;
    expect(address).toMatch(/^C[A-Z2-7]{55}$/);
    expect((await business('GET', `/v1/accounts/${accountId}`)).body).toMatchObject({
      status: 'ready',
      kind: 'passkey',
      address,
    });

    // Anybody pays into it.
    const payer = await chain.holder(usd, 500_000_000n);
    await chain.transfer(payer, usd.contract, address, 300_000_000n);
    const shop = (await chain.holder(usd, 0n)).publicKey();

    // The business asks for a payment, and the customer sees exactly that.
    const payment = await askPayment(accountId, 120_000_000n, shop);
    expect(payment.status).toBe('waiting');
    const token = tokenOf(payment.url);
    expect((await page('view', { token })).body.payment).toEqual({
      asset: { code: 'USDC', issuer: usd.issuer.publicKey(), decimals: 7 },
      amount: '120000000',
      destination: shop,
      balance: '300000000',
    });

    // Nobody else approves it: another passkey, or theirs on another website.
    const stranger = await approveWith(token, new TestPasskey());
    expect(stranger.body.error.code).toBe('signature_invalid');
    const elsewhere = await approveWith(token, phone, { domain: 'acme.example' });
    expect(elsewhere.body.error.code).toBe('signature_invalid');
    const stale = await approveWith(token, phone, { challenge: randomBytes(32) });
    expect(stale.body.error.code).toBe('signature_invalid');
    expect(await balance(address)).toBe(300_000_000n);

    // They approve it, and it is paid.
    const approved = await approveWith(token, phone);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body).toMatchObject({ status: 'confirmed', tx_hash: expect.any(String) });
    expect(await balance(shop)).toBe(120_000_000n);
    expect(await balance(address)).toBe(180_000_000n);
    expect((await business('GET', `/v1/payments/${payment.payment_id}`)).body).toMatchObject({
      status: 'confirmed',
      tx_hash: approved.body.tx_hash,
    });
    // Once.
    expect((await approveWith(token, phone).catch(() => null))?.status).not.toBe(200);
    expect((await page('approve/begin', { token })).body.error.code).toBe('request_closed');

    // More than it holds is not even asked of them.
    const big = tokenOf((await askPayment(accountId, 500_000_000n, shop)).url);
    expect((await page('approve/begin', { token: big })).body.error.code).toBe(
      'insufficient_funds',
    );
    // They may say no.
    const declined = await page('decline', { token: big });
    expect(declined.body.status).toBe('declined');

    // A backup device, right after: made on the new device, approved with the first.
    const backup = await page('backup', { token: setUpToken });
    expect(backup.status, JSON.stringify(backup.body)).toBe(200);
    const laptop = new TestPasskey();
    const begun = await page('passkey/begin', { token: backup.body.token });
    expect(begun.body.exclude).toEqual([b64(phone.credentialId)]);
    const registered = laptop.register(Buffer.from(begun.body.challenge, 'base64url'));
    const added = await page('passkey/finish', {
      token: backup.body.token,
      credential_id: b64(registered.credentialId),
      client_data_json: b64(registered.clientDataJSON),
      authenticator_data: b64(registered.authenticatorData),
      public_key: b64(registered.publicKey),
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.approval.allow).toEqual([b64(phone.credentialId)]);
    // The new device cannot approve itself.
    const itself = await approveWith(backup.body.token, laptop);
    expect(itself.body.error.code).toBe('signature_invalid');
    const confirmed = await approveWith(backup.body.token, phone);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body).toMatchObject({ status: 'confirmed', account: { devices: 2 } });

    // The backup device pays on its own.
    const second = tokenOf((await askPayment(accountId, 30_000_000n, shop)).url);
    const byLaptop = await approveWith(second, laptop);
    expect(byLaptop.body.status, JSON.stringify(byLaptop.body)).toBe('confirmed');
    expect(await balance(address)).toBe(150_000_000n);

    // What the business was told.
    const { rows } = await owner.query<{ event_type: string }>(
      'SELECT event_type FROM outbox WHERE tenant_id = $1 ORDER BY id',
      [tenantId],
    );
    expect(rows.map((r) => r.event_type)).toEqual([
      'account.ready',
      'payment.confirmed',
      'payment.declined',
      'device.added',
      'payment.confirmed',
    ]);
  }, 900_000);
});

describe('an account that a customer connects with their wallet', () => {
  it('is their own, and pays only what they sign', async () => {
    const wallet = await chain.holder(usd, 200_000_000n);
    const asked = await business('POST', '/v1/accounts', { external_ref: 'bo' });
    const accountId = asked.body.account.account_id as string;
    const setUpToken = tokenOf(asked.body.set_up.url);

    // Somebody else's signature makes it nobody's.
    const begun = await page('wallet/begin', { token: setUpToken, address: wallet.publicKey() });
    expect(begun.body.message).toContain(wallet.publicKey());
    const forged = await page('wallet/finish', {
      token: setUpToken,
      address: wallet.publicKey(),
      signature: Buffer.from(Keypair.random().signMessage(begun.body.message)).toString('base64'),
    });
    expect(forged.body.error.code).toBe('signature_invalid');
    const connected = await page('wallet/finish', {
      token: setUpToken,
      address: wallet.publicKey(),
      signature: Buffer.from(wallet.signMessage(begun.body.message)).toString('base64'),
    });
    expect(connected.body, JSON.stringify(connected.body)).toMatchObject({
      status: 'confirmed',
      account: { kind: 'wallet', address: wallet.publicKey() },
    });

    const shop = (await chain.holder(usd, 0n)).publicKey();
    const token = tokenOf((await askPayment(accountId, 50_000_000n, shop)).url);
    const prepared = await page('approve/begin', { token });
    expect(prepared.body).toMatchObject({ method: 'wallet', address: wallet.publicKey() });

    // What the wallet signs is what was prepared, or nothing is sent.
    const other = TransactionBuilder.fromXDR(
      prepared.body.transaction,
      chain.networkPassphrase,
    ) as import('@stellar/stellar-sdk').Transaction;
    const stranger = Keypair.random();
    other.sign(stranger);
    expect(
      (await page('approve/finish', { token, signed_transaction: other.toXDR() })).body.error.code,
    ).toBe('signature_invalid');

    const tx = TransactionBuilder.fromXDR(
      prepared.body.transaction,
      chain.networkPassphrase,
    ) as import('@stellar/stellar-sdk').Transaction;
    tx.sign(wallet);
    const paid = await page('approve/finish', { token, signed_transaction: tx.toXDR() });
    expect(paid.body, JSON.stringify(paid.body)).toMatchObject({ status: 'confirmed' });
    expect(await balance(shop)).toBe(50_000_000n);
    expect(await balance(wallet.publicKey())).toBe(150_000_000n);
  }, 600_000);
});
