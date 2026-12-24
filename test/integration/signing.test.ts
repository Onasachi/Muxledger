import { randomBytes } from 'node:crypto';
import { buildServer } from '@muxledger/api';
import {
  accountWatchStore,
  createApiKey,
  createAsset,
  createTenant,
  type Database,
  SecretBox,
} from '@muxledger/core';
import { AccountWatch } from '@muxledger/ingestor';
import {
  AccountCheckError,
  ADMIN_RULE_ID,
  ALLOWANCE_CODE,
  allowanceTransfer,
  allowanceValidUntil,
  chainReader,
  checkNewAccount,
  checkPasskeyApproval,
  hostFunction,
  keepContracts,
  LocalSigner,
  ledgerAt,
  parseAddress,
  RpcEventSource,
  randomNonce,
  readContextRules,
  readContractInstance,
  readHolding,
  sendAndWait,
  signAuthEntry,
  simulateRead,
  sleep,
  transferCall,
  unsignedAuthEntry,
} from '@muxledger/stellar';
import {
  Address,
  Asset,
  Keypair,
  Operation,
  StrKey,
  scValToNative,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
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
let database_: Awaited<ReturnType<typeof createDatabase>>;
let ingestor: Database;
let drop: () => Promise<void>;
let sponsor: Keypair;
let api: Awaited<ReturnType<typeof buildServer>>;
let sign: Awaited<ReturnType<typeof buildSignServer>>;
let key: string;
let tenantId: string;

beforeAll(async () => {
  chain = await Chain.create(inject('rpcUrl'), inject('networkPassphrase'));
  usd = await chain.issueAsset('USDC');
  const database = await createDatabase(inject('databaseUrl'));
  database_ = database;
  owner = database.owner;
  ingestor = database.as('ingestor');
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
    rpc: chain.rpc,
  });
  sponsor = await chain.fundedAccount();
  const desk = new SigningDesk({
    db: database.as('sign'),
    rpc: chain.rpc,
    networkPassphrase: chain.networkPassphrase,
    // Deploys what accounts use, and has no say over any account.
    sponsor,
    // The business's own fee account pays for what its customers do.
    sealBox: new SecretBox('33'.repeat(32)),
    fund: (address) => chain.friendbot(address),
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

/**
 * As the signing page checks it before the passkey signs: what it would sign is the payment that
 * the page shows, and nothing more (packages/stellar, checkPasskeyApproval).
 */
async function checkAsShown(token: string, approval: { challenge: string; entry: string }) {
  const { body: view } = await page('view', { token });
  if (view.kind === 'allowance' || view.kind === 'end_allowance') {
    return checkAllowanceAsShown(view, approval);
  }
  if (view.kind !== 'payment') return;
  const { payment, account } = view;
  const asset =
    payment.asset.issuer === null
      ? Asset.native()
      : new Asset(payment.asset.code, payment.asset.issuer);
  const fee = payment.network_fee;
  checkPasskeyApproval({
    entry: approval.entry,
    challenge: Buffer.from(approval.challenge, 'base64url'),
    shown: {
      kind: 'payment',
      account: account.address,
      token: asset.contractId(chain.networkPassphrase),
      amount: BigInt(payment.amount),
      destination: payment.destination,
      fee: fee.paid_by === 'customer' && fee.amount !== null ? BigInt(fee.amount) : null,
    },
    networkPassphrase: chain.networkPassphrase,
  });
}

/**
 * As the signing page checks an allowance (apps/dashboard/lib/sign-check.ts): the verifier and
 * policy that it names run this build's code, it ends no later than shown, and the entry is exactly
 * the rule shown; or, to end one, the removal of its rule and nothing else.
 */
async function checkAllowanceAsShown(
  view: {
    kind: string;
    account: { address: string };
    allowance: {
      asset: { code: string; issuer: string | null };
      amount: string;
      per_period: string;
      period_seconds: number;
      destination: string;
      spender: string;
      valid_until: string | null;
      rule_id: number | null;
      verifier: string;
      policy: string;
    };
  },
  approval: { challenge: string; entry: string },
) {
  const { allowance: a, account } = view;
  const challenge = Buffer.from(approval.challenge, 'base64url');
  const { networkPassphrase } = chain;
  if (view.kind === 'end_allowance') {
    checkPasskeyApproval({
      entry: approval.entry,
      challenge,
      shown: { kind: 'end_allowance', account: account.address, ruleId: a.rule_id! },
      networkPassphrase,
    });
    return;
  }
  const network = chainReader(chain.rpc, networkPassphrase);
  expect(await network.code(a.verifier)).toBe(ALLOWANCE_CODE.verifier);
  expect(await network.code(a.policy)).toBe(ALLOWANCE_CODE.policy);
  const until = allowanceValidUntil(approval.entry);
  expect(until === null).toBe(a.valid_until === null);
  if (until !== null) {
    const latest = await chain.rpc.getLatestLedger();
    expect(until).toBeGreaterThan(latest);
    expect(until).toBeLessThanOrEqual(ledgerAt(new Date(a.valid_until!), latest) + 120);
  }
  const asset = a.asset.issuer === null ? Asset.native() : new Asset(a.asset.code, a.asset.issuer);
  checkPasskeyApproval({
    entry: approval.entry,
    challenge,
    shown: {
      kind: 'allowance',
      account: account.address,
      token: asset.contractId(networkPassphrase),
      spender: a.spender,
      verifier: a.verifier,
      policy: a.policy,
      amount: BigInt(a.amount),
      perPeriod: BigInt(a.per_period),
      periodSeconds: a.period_seconds,
      destination: a.destination,
      validUntilLedger: until,
    },
    networkPassphrase,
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
  await checkAsShown(token, begun.body);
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
    // As the page checks it, on the network: this build's account, of this passkey alone.
    const network = chainReader(chain.rpc, chain.networkPassphrase);
    await checkNewAccount(network, { account: address, keyData: phone.keyData() });
    await expect(
      checkNewAccount(network, { account: address, keyData: new TestPasskey().keyData() }),
    ).rejects.toBeInstanceOf(AccountCheckError);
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
      network_fee: { paid_by: 'business', amount: null },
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
    // As the page checks it: it adds the passkey just made, with the verifier that the account has.
    const ownerRule = (await readContextRules(chain.rpc, chain.networkPassphrase, address)).find(
      (rule) => rule.id === ADMIN_RULE_ID,
    )!;
    const [verifier] = ownerRule.signers.flatMap((s) =>
      s.kind === 'external' ? [s.verifier] : [],
    );
    checkPasskeyApproval({
      entry: added.body.approval.entry,
      challenge: Buffer.from(added.body.approval.challenge, 'base64url'),
      shown: {
        kind: 'add_device',
        account: address,
        signer: { verifier: verifier!, publicKey: laptop.keyData() },
      },
      networkPassphrase: chain.networkPassphrase,
    });
    expect(() =>
      checkPasskeyApproval({
        entry: added.body.approval.entry,
        challenge: Buffer.from(added.body.approval.challenge, 'base64url'),
        shown: {
          kind: 'add_device',
          account: address,
          signer: { verifier: verifier!, publicKey: new TestPasskey().keyData() },
        },
        networkPassphrase: chain.networkPassphrase,
      }),
    ).toThrow('another signer');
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

    // The business paid for all of it, from its own fee account (Friendbot gave it 10,000 XLM).
    const fees = await business('GET', '/v1/fee-account');
    expect(fees.body.address).toMatch(/^G[A-Z2-7]{55}$/);
    expect(BigInt(fees.body.balance)).toBeLessThan(100_000_000_000n);
    expect(BigInt(fees.body.balance)).toBeGreaterThan(99_000_000_000n);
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

describe('what arrives in customers’ accounts', () => {
  it('is reported once, and what they hold is what the chain says', async () => {
    const watch = new AccountWatch({
      source: new RpcEventSource({ rpc: chain.rpc }),
      store: accountWatchStore(ingestor),
      latestLedger: () => chain.rpc.getLatestLedger(),
    });
    const asked = await business('POST', '/v1/accounts', { external_ref: 'cy' });
    const accountId = asked.body.account.account_id as string;
    const made = await makeWithPasskey(tokenOf(asked.body.set_up.url), new TestPasskey());
    const address = made.body.view.account.address as string;
    // The watch starts from now.
    await watch.pollOnce();

    const payer = await chain.holder(usd, 100_000_000n);
    await chain.transfer(payer, usd.contract, address, 40_000_000n);
    let seen: { amount: string; from: string; tx_hash: string }[] = [];
    for (let tries = 0; tries < 30 && seen.length === 0; tries++) {
      await watch.pollOnce();
      seen = (await business('GET', `/v1/accounts/${accountId}/deposits`)).body.data;
      if (seen.length === 0) await sleep(2_000);
    }
    expect(seen).toEqual([
      expect.objectContaining({
        amount: '40000000',
        from: payer.publicKey(),
        asset_contract: usd.contract,
      }),
    ]);
    // Read again, kept once.
    await watch.pollOnce();
    expect((await business('GET', `/v1/accounts/${accountId}/deposits`)).body.data).toHaveLength(1);
    const { rows } = await owner.query<{ payload: { deposit: { amount: string } } }>(
      `SELECT payload FROM outbox WHERE tenant_id = $1 AND event_type = 'deposit.received'`,
      [tenantId],
    );
    expect(rows.map((r) => r.payload.deposit.amount)).toEqual(['40000000']);

    // Paid at the address that they are given, W...: their account, with their number. It
    // arrives in their account all the same, and the deposit says the number.
    const mine = (await business('GET', `/v1/accounts/${accountId}`)).body;
    expect(mine.deposit_address).toBe(made.body.view.account.deposit_address);
    expect(parseAddress(mine.deposit_address)).toMatchObject({
      kind: 'muxedContract',
      base: address,
      muxedId: BigInt(mine.muxed_id),
    });
    await chain.transfer(payer, usd.contract, mine.deposit_address, 2_000_000n);
    let numbered: { amount: string; to_muxed_id: string | null }[] = [];
    for (let tries = 0; tries < 30 && numbered.length === 0; tries++) {
      await watch.pollOnce();
      const { data } = (await business('GET', `/v1/accounts/${accountId}/deposits`)).body as {
        data: { amount: string; to_muxed_id: string | null }[];
      };
      numbered = data.filter((d) => d.to_muxed_id !== null);
      if (numbered.length === 0) await sleep(2_000);
    }
    expect(numbered).toEqual([
      expect.objectContaining({ amount: '2000000', to_muxed_id: mine.muxed_id }),
    ]);

    // What it holds, as the chain says.
    const held = await business('GET', `/v1/accounts/${accountId}/balances`);
    expect(held.body.data).toEqual([
      expect.objectContaining({
        asset_contract: usd.contract,
        balance: '42000000',
        trustline: null,
      }),
    ]);
    // A wallet that cannot hold the asset says so.
    const wallet = await chain.fundedAccount();
    const other = await business('POST', '/v1/accounts', { external_ref: 'dee' });
    const token = tokenOf(other.body.set_up.url);
    const begun = await page('wallet/begin', { token, address: wallet.publicKey() });
    await page('wallet/finish', {
      token,
      address: wallet.publicKey(),
      signature: Buffer.from(wallet.signMessage(begun.body.message)).toString('base64'),
    });
    const theirs = await business('GET', `/v1/accounts/${other.body.account.account_id}/balances`);
    expect(theirs.body.data).toEqual([expect.objectContaining({ balance: '0', trustline: false })]);

    // Kept from being archived: here, whatever it has left.
    const before = await readContractInstance(chain.rpc, address);
    const extended = await keepContracts(chain.context(sponsor), {
      contracts: [address],
      ledgers: 120 * 17_280,
      below: 1_000 * 17_280,
    });
    expect(extended).toEqual([address]);
    const after = await readContractInstance(chain.rpc, address);
    expect(after.liveUntilLedger!).toBeGreaterThan(before.liveUntilLedger!);
    expect(after.liveUntilLedger! - after.ledger).toBeGreaterThan(119 * 17_280);
  }, 600_000);
});

describe('a business whose fee account is empty', () => {
  it('cannot have anything sent for its customers, and is told', async () => {
    const broke = await owner.tx(async (tx) => {
      const made = await createTenant(tx, {
        name: 'Broke',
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
    const { key: brokeKey } = await createApiKey(owner, {
      tenantId: broke.id,
      name: 'test',
      scopes: ['read', 'write'],
    });
    // A signing service that cannot fund fee accounts, as on the public network.
    const unfunded = await buildSignServer({
      desk: new SigningDesk({
        db: database_.as('sign'),
        rpc: chain.rpc,
        networkPassphrase: chain.networkPassphrase,
        sponsor,
        sealBox: new SecretBox('33'.repeat(32)),
        wasm: artifacts(),
        page: { domain: SIGNING_DOMAIN, origins: [`https://${SIGNING_DOMAIN}`] },
        logger,
      }),
      logger,
      token: SIGN_TOKEN,
    });
    const call = async (path: string, body: object) => {
      const response = await unfunded.inject({
        method: 'POST',
        url: `/v1/${path}`,
        headers: { authorization: `Bearer ${SIGN_TOKEN}` },
        payload: body,
      });
      return { status: response.statusCode, body: response.json() };
    };
    try {
      const asked = await api.inject({
        method: 'POST',
        url: '/v1/accounts',
        headers: { authorization: `Bearer ${brokeKey}`, 'idempotency-key': 'broke-1' },
        payload: { external_ref: 'eve' },
      });
      const token = tokenOf(asked.json().set_up.url);
      const begun = await call('passkey/begin', { token });
      const made = new TestPasskey().register(Buffer.from(begun.body.challenge, 'base64url'));
      const refused = await call('passkey/finish', {
        token,
        credential_id: b64(made.credentialId),
        client_data_json: b64(made.clientDataJSON),
        authenticator_data: b64(made.authenticatorData),
        public_key: b64(made.publicKey),
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'fees_unpaid',
        message: expect.stringContaining('Broke cannot pay the network'),
      });
      // Nothing was made, and the link still works for when it can pay.
      expect((await call('view', { token })).body).toMatchObject({
        status: 'waiting',
        account: { kind: null },
      });
      const { rows } = await owner.query<{ payload: { fee_account: { address: string } } }>(
        `SELECT payload FROM outbox WHERE tenant_id = $1 AND event_type = 'fees.low'`,
        [broke.id],
      );
      expect(rows).toHaveLength(1);
      const fees = await api.inject({
        method: 'GET',
        url: '/v1/fee-account',
        headers: { authorization: `Bearer ${brokeKey}` },
      });
      expect(fees.json()).toMatchObject({
        address: rows[0]!.payload.fee_account.address,
        balance: '0',
      });
    } finally {
      await unfunded.close();
    }
  }, 300_000);
});

describe('a business whose customers pay the network fees', () => {
  it('has them pay it back with the same approval, or their wallet pay its own', async () => {
    const payers = await owner.tx(async (tx) => {
      const made = await createTenant(tx, {
        name: 'Payers',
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
    const { key: payersKey } = await createApiKey(owner, {
      tenantId: payers.id,
      name: 'test',
      scopes: ['read', 'write'],
    });
    const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object) => {
      const response = await api.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${payersKey}`,
          ...(method !== 'GET' && { 'idempotency-key': randomBytes(8).toString('hex') }),
        },
        ...(body && { payload: body }),
      });
      return response.json();
    };
    expect(await call('PATCH', '/v1/fee-account', { paid_by: 'customer' })).toEqual({
      paid_by: 'customer',
    });
    const native = await chain.nativeContract();
    const xlmOf = async (address: string) =>
      (
        await readHolding(
          chain.rpc,
          chain.networkPassphrase,
          { contract: native, code: 'XLM', issuer: null },
          address,
        )
      ).balance;

    // A passkey account, with USDC.
    const asked = await call('POST', '/v1/accounts', { external_ref: 'fay' });
    const phone = new TestPasskey();
    const made = await makeWithPasskey(tokenOf(asked.set_up.url), phone);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const address = made.body.view.account.address as string;
    const holder = await chain.holder(usd, 100_000_000n);
    await chain.transfer(holder, usd.contract, address, 50_000_000n);
    const shop = (await chain.holder(usd, 0n)).publicKey();
    const payment = await call('POST', `/v1/accounts/${asked.account.account_id}/payments`, {
      asset: usd.contract,
      amount: '10000000',
      destination: shop,
    });
    const token = tokenOf(payment.url);

    // Without XLM it cannot pay the fee: said before anything is signed.
    const refused = await page('approve/begin', { token });
    expect(refused.body.error).toMatchObject({
      code: 'insufficient_funds',
      message: expect.stringContaining('network fee'),
    });
    // With some, the payment and the fee back go with one approval.
    await chain.transfer(holder, native, address, 20_000_000n);
    const seen = await page('view', { token });
    expect(seen.body.payment.network_fee).toEqual({
      paid_by: 'customer',
      amount: expect.stringMatching(/^[1-9][0-9]*$/),
    });
    const feeAccount = (await call('GET', '/v1/fee-account')).address as string;
    const before = { customer: await xlmOf(address), business: await xlmOf(feeAccount) };
    const approved = await approveWith(token, phone);
    expect(approved.body, JSON.stringify(approved.body)).toMatchObject({ status: 'confirmed' });
    const paid = await call('GET', `/v1/payments/${payment.payment_id}`);
    const fee = BigInt(paid.network_fee);
    expect(await balance(shop)).toBe(10_000_000n);
    // The customer paid exactly the fee that they approved; the business got it back, and lost
    // nothing to what the network took.
    expect(await xlmOf(address)).toBe(before.customer - fee);
    const business = await xlmOf(feeAccount);
    console.log('fee paid back', fee, 'business kept', business - before.business);
    expect(business).toBeGreaterThanOrEqual(before.business);

    // To another customer's address, W...: their account with their number on it. The fee goes
    // back with the same approval, and the page checks the numbered address that it shows.
    const third = await call('POST', '/v1/accounts', { external_ref: 'hal' });
    const halMade = await makeWithPasskey(tokenOf(third.set_up.url), new TestPasskey());
    expect(halMade.status, JSON.stringify(halMade.body)).toBe(200);
    const hal = await call('GET', `/v1/accounts/${third.account.account_id}`);
    expect(parseAddress(hal.deposit_address)).toMatchObject({
      kind: 'muxedContract',
      base: hal.address,
      muxedId: BigInt(hal.muxed_id),
    });
    const toHal = await call('POST', `/v1/accounts/${asked.account.account_id}/payments`, {
      asset: usd.contract,
      amount: '3000000',
      destination: hal.deposit_address,
    });
    expect(toHal.destination).toBe(hal.deposit_address);
    const halPaid = await approveWith(tokenOf(toHal.url), phone);
    expect(halPaid.body, JSON.stringify(halPaid.body)).toMatchObject({ status: 'confirmed' });
    expect(await balance(hal.address)).toBe(3_000_000n);

    // A wallet pays its own fee: nobody sponsors it.
    const wallet = await chain.holder(usd, 30_000_000n);
    const other = await call('POST', '/v1/accounts', { external_ref: 'gus' });
    const setUp = tokenOf(other.set_up.url);
    const begun = await page('wallet/begin', { token: setUp, address: wallet.publicKey() });
    await page('wallet/finish', {
      token: setUp,
      address: wallet.publicKey(),
      signature: Buffer.from(wallet.signMessage(begun.body.message)).toString('base64'),
    });
    const second = await call('POST', `/v1/accounts/${other.account.account_id}/payments`, {
      asset: usd.contract,
      amount: '5000000',
      destination: shop,
    });
    const walletToken = tokenOf(second.url);
    const prepared = await page('approve/begin', { token: walletToken });
    const tx = TransactionBuilder.fromXDR(
      prepared.body.transaction,
      chain.networkPassphrase,
    ) as import('@stellar/stellar-sdk').Transaction;
    expect(BigInt(tx.fee)).toBeGreaterThan(10_000n);
    tx.sign(wallet);
    const walletBefore = await xlmOf(wallet.publicKey());
    const businessBefore = await xlmOf(feeAccount);
    const sent = await page('approve/finish', {
      token: walletToken,
      signed_transaction: tx.toXDR(),
    });
    expect(sent.body, JSON.stringify(sent.body)).toMatchObject({ status: 'confirmed' });
    expect(await balance(shop)).toBe(15_000_000n);
    const spent = walletBefore - (await xlmOf(wallet.publicKey()));
    expect(spent).toBeGreaterThan(0n);
    expect(spent).toBeLessThanOrEqual(BigInt(tx.fee));
    expect(await xlmOf(feeAccount)).toBe(businessBefore);
  }, 600_000);
});

describe('an allowance that a customer gives a business', () => {
  it('lets the business key take up to its limits, to its address only, until it is ended', async () => {
    // A customer with a passkey account and money in it; a shop that is paid at its W... address.
    const makeAccount = async (ref: string, passkey: TestPasskey) => {
      const asked = await business('POST', '/v1/accounts', { external_ref: ref });
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      const made = await makeWithPasskey(tokenOf(asked.body.set_up.url), passkey);
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      return {
        id: asked.body.account.account_id as string,
        address: made.body.view.account.address as string,
        deposit: made.body.view.account.deposit_address as string,
      };
    };
    const phone = new TestPasskey();
    const customer = await makeAccount('subscriber', phone);
    const shop = await makeAccount('the-shop', new TestPasskey());
    expect(shop.deposit).toMatch(/^W/);
    const payer = await chain.holder(usd, 500_000_000n);
    await chain.transfer(payer, usd.contract, customer.address, 300_000_000n);

    // The business asks for it, with its own key, which MuxLedger never sees.
    const spender = Keypair.random();
    const validUntil = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const asked = await business('POST', `/v1/accounts/${customer.id}/allowances`, {
      asset: usd.contract,
      amount: '50000000',
      per_period: '80000000',
      period_seconds: 3_600,
      destination: shop.deposit,
      spender: spender.publicKey(),
      valid_until: validUntil,
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body).toMatchObject({ status: 'waiting', rule_id: null, tx_hash: null });
    const allowanceId = asked.body.allowance_id as string;
    const token = tokenOf(asked.body.url);
    const { body: view } = await page('view', { token });
    expect(view).toMatchObject({
      kind: 'allowance',
      payment: null,
      allowance: {
        asset: { code: 'USDC', issuer: usd.issuer.publicKey(), decimals: 7 },
        amount: '50000000',
        per_period: '80000000',
        period_seconds: 3_600,
        destination: shop.deposit,
        spender: spender.publicKey(),
        status: 'waiting',
        rule_id: null,
      },
    });
    // Nobody else gives it.
    expect((await approveWith(token, new TestPasskey())).body.error.code).toBe('signature_invalid');

    // The customer allows it with their passkey (approveWith checks it as the page does).
    const given = await approveWith(token, phone);
    expect(given.status, JSON.stringify(given.body)).toBe(200);
    expect(given.body).toMatchObject({ status: 'confirmed', allowance: { status: 'active' } });
    const active = (await business('GET', `/v1/allowances/${allowanceId}`)).body;
    expect(active).toMatchObject({ status: 'active', tx_hash: given.body.tx_hash });
    const ruleId = active.rule_id as number;
    expect(ruleId).toBeGreaterThan(ADMIN_RULE_ID);
    const rule = (
      await readContextRules(chain.rpc, chain.networkPassphrase, customer.address)
    ).find((r) => r.id === ruleId);
    expect(rule).toMatchObject({ name: 'allowance', contract: usd.contract });
    expect(rule!.validUntil).toBeGreaterThan(await chain.rpc.getLatestLedger());

    // What the business's key signs, under that rule. Anybody sends it.
    const sender = await chain.fundedAccount();
    const verifier = view.allowance.verifier as string;
    const take = async (to: string, amount: bigint, key = spender) => {
      const call = transferCall({ token: usd.contract, from: customer.address, to, amount });
      const entry = await signAuthEntry({
        entry: unsignedAuthEntry({
          account: customer.address,
          call,
          nonce: randomNonce(),
          expirationLedger: (await chain.rpc.getLatestLedger()) + 60,
        }),
        contextRuleId: ruleId,
        verifier,
        signer: new LocalSigner(key.secret()),
        networkPassphrase: chain.networkPassphrase,
      });
      return sendAndWait({
        rpc: chain.rpc,
        networkPassphrase: chain.networkPassphrase,
        source: sender,
        operation: Operation.invokeHostFunction({ func: hostFunction(call), auth: [entry] }),
      });
    };
    // Within the limit, to the shop's W... address, with the helper that a business uses.
    const first = await allowanceTransfer({
      rpc: chain.rpc,
      networkPassphrase: chain.networkPassphrase,
      account: customer.address,
      ruleId,
      token: usd.contract,
      to: shop.deposit,
      amount: 50_000_000n,
      spender: new LocalSigner(spender.secret()),
    });
    await sendAndWait({
      rpc: chain.rpc,
      networkPassphrase: chain.networkPassphrase,
      source: sender,
      operation: Operation.invokeHostFunction({
        func: hostFunction(first.call),
        auth: [first.entry],
      }),
    });
    expect(await balance(shop.address)).toBe(50_000_000n);
    // More at once than allowed, to anybody else, or signed by another key: refused.
    await expect(take(shop.deposit, 50_000_001n)).rejects.toThrow();
    await expect(take(Keypair.random().publicKey(), 1_000_000n)).rejects.toThrow();
    await expect(take(shop.deposit, 1_000_000n, Keypair.random())).rejects.toThrow();
    // To the shop's own address, which is the same, up to what is left of the period.
    await take(shop.address, 30_000_000n);
    expect(await balance(shop.address)).toBe(80_000_000n);
    await expect(take(shop.deposit, 1n)).rejects.toThrow();
    expect(await balance(customer.address)).toBe(220_000_000n);

    // The customer ends it.
    const end = await business('POST', `/v1/allowances/${allowanceId}/end-links`, {});
    expect(end.status, JSON.stringify(end.body)).toBe(201);
    expect(end.body).toMatchObject({ kind: 'end_allowance', allowance_id: allowanceId });
    const endToken = tokenOf(end.body.url);
    expect((await page('view', { token: endToken })).body).toMatchObject({
      kind: 'end_allowance',
      allowance: { status: 'active', rule_id: ruleId },
    });
    const ended = await approveWith(endToken, phone);
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body).toMatchObject({ status: 'confirmed', allowance: { status: 'ended' } });
    expect((await business('GET', `/v1/allowances/${allowanceId}`)).body).toMatchObject({
      status: 'ended',
      end_tx_hash: ended.body.tx_hash,
    });
    const rules = await readContextRules(chain.rpc, chain.networkPassphrase, customer.address);
    expect(rules.map((r) => r.id)).toEqual([ADMIN_RULE_ID]);
    // Nothing more can be taken with it, even within its limits.
    await expect(take(shop.deposit, 1n)).rejects.toThrow();
    expect(await balance(customer.address)).toBe(220_000_000n);
    const { rows } = await owner.query<{ event_type: string }>(
      `SELECT event_type FROM outbox WHERE tenant_id = $1 AND event_type LIKE 'allowance.%'
        ORDER BY id`,
      [tenantId],
    );
    expect(rows.map((r) => r.event_type)).toEqual(['allowance.active', 'allowance.ended']);
  }, 900_000);
});
