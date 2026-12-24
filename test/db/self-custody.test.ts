import { createHash, randomBytes } from 'node:crypto';
import { buildServer } from '@muxledger/api';
import {
  accountWatchStore,
  addPasskey,
  askForAllowance,
  askForDevice,
  askForDeviceAfterSetUp,
  askForPayment,
  askToEndAllowance,
  askToSetUp,
  businessesWithoutFeeAccounts,
  cancelSigningRequest,
  confirmAllowance,
  confirmDevice,
  confirmEndAllowance,
  confirmPayment,
  createApiKey,
  createAsset,
  createCustomerAccount,
  createTenant,
  type Database,
  declinePayment,
  declineSigningRequest,
  expireSigningRequests,
  failSigningRequest,
  feeAccountOf,
  getAllowance,
  getCustomerAccount,
  getSigningRequest,
  listAccountDeposits,
  listAllowances,
  listCustomerAccounts,
  listSigningRequests,
  networkFeesPaidBy,
  type OpenSigningRequest,
  openFeeAccount,
  openSigningRequest,
  passkeysOf,
  prepareSigningRequest,
  reopenSigningRequest,
  SecretBox,
  setNetworkFeesPaidBy,
  setUpAccount,
  storeFeeAccount,
  submitSigningRequest,
  submittedSigningRequests,
} from '@muxledger/core';
import { parseAddress } from '@muxledger/stellar';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';

const contract = () => StrKey.encodeContract(randomBytes(32));
const sha256 = (data: string) => createHash('sha256').update(data).digest();

let owner: Database;
let as: (role: RoleName) => Database;
let drop: () => Promise<void>;
let api: Database;
let sign: Database;
beforeEach(async () => {
  ({ owner, as, drop } = await createDatabase(inject('databaseUrl')));
  api = as('api');
  sign = as('sign');
});
afterEach(async () => {
  await drop();
});

/** A business with USDC, as the command line makes it. */
async function business(name = 'Acme') {
  return owner.tx(async (tx) => {
    const tenant = await createTenant(tx, { name, account: contract(), startLedger: 1_000 });
    const usdc = await createAsset(tx, {
      tenantId: tenant.id,
      contract: contract(),
      code: 'USDC',
      issuer: Keypair.random().publicKey(),
      decimals: 7,
      openingBalance: 0n,
      openingLedger: 1_000,
    });
    return { tenant, usdc };
  });
}

/** A passkey as the signing page registers it. */
function passkey() {
  const publicKey = Buffer.concat([Buffer.from([4]), randomBytes(64)]);
  const credentialId = randomBytes(16);
  const keyData = Buffer.concat([publicKey, sha256('sign.example.com'), credentialId]);
  return { publicKey, credentialId, keyData };
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => 'done',
    (error: { code?: string; message?: string }) => error.code ?? String(error),
  );
const message = (promise: Promise<unknown>) =>
  promise.then(
    () => 'done',
    (error: Error) => error.message,
  );

/** Asks for an account and sets it up with a passkey, as the API and the signing page do. */
async function accountOf(tenantId: string, ref = `customer-${randomBytes(4).toString('hex')}`) {
  const made = await api.tx((tx) => createCustomerAccount(tx, tenantId, ref));
  const { token } = await api.tx((tx) => askToSetUp(tx, tenantId, made.id));
  const open = (await openSigningRequest(sign, token))!;
  const key = passkey();
  const passkeyId = await addPasskey(sign, { tenantId, accountId: made.id, ...key });
  const address = contract();
  const set = await sign.tx((tx) =>
    setUpAccount(tx, open, { kind: 'passkey', address, passkeyId }),
  );
  return { account: set, token, passkeyId, key };
}

const webhooks = async (tenantId: string) =>
  (
    await owner.query<{ event_type: string; event_id: string; payload: Record<string, unknown> }>(
      'SELECT event_type, event_id, payload FROM outbox WHERE tenant_id = $1 ORDER BY id',
      [tenantId],
    )
  ).rows;

describe('an account that a customer holds', () => {
  it('is asked for by the business, and made by the customer', async () => {
    const { tenant } = await business();
    const made = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'ada'));
    expect(made).toMatchObject({ externalRef: 'ada', kind: null, address: null, setUpAt: null });
    expect(await code(api.tx((tx) => createCustomerAccount(tx, tenant.id, 'ada')))).toBe(
      'account_exists',
    );
    expect(await code(api.tx((tx) => createCustomerAccount(tx, tenant.id, ' ')))).toBe(
      'invalid_request',
    );

    const { request, token } = await api.tx((tx) =>
      askToSetUp(tx, tenant.id, made.id, { returnUrl: 'https://acme.example/done' }),
    );
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(request).toMatchObject({ kind: 'set_up', status: 'waiting', accountId: made.id });
    const days = (request.expiresAt.getTime() - request.createdAt.getTime()) / 86_400_000;
    expect(days).toBeCloseTo(7, 3);
    // Only the hash of the secret is kept.
    const { rows } = await owner.query<{ token_hash: Buffer }>(
      'SELECT token_hash FROM signing_requests WHERE id = $1',
      [request.id],
    );
    expect(rows[0]!.token_hash).toEqual(sha256(token));

    // The business cannot make it for the customer, nor say whose it is.
    const address = contract();
    for (const sql of [
      `UPDATE customer_accounts SET kind = 'passkey', address = '${address}'`,
      `INSERT INTO passkeys (tenant_id, customer_account_id, credential_id, public_key, key_data)
       VALUES ('${tenant.id}', '${made.id}', '\\x01', '\\x01', '\\x01')`,
      `UPDATE signing_requests SET status = 'confirmed'`,
      `UPDATE signing_requests SET challenge = '\\x01'`,
    ]) {
      expect(await code(api.query(sql)), sql).toMatch(/^(42501|done)$/);
    }
    expect(await code(api.query(`UPDATE signing_requests SET status = 'confirmed'`))).toBe('42501');
    expect((await getCustomerAccount(api, tenant.id, made.id)).kind).toBeNull();

    // The customer opens the link, and makes the account with a passkey.
    expect(await openSigningRequest(sign, 'x'.repeat(43))).toBeNull();
    expect(await openSigningRequest(sign, `${token}x`)).toBeNull();
    const open = (await openSigningRequest(sign, token))!;
    expect(open).toMatchObject({
      businessName: 'Acme',
      kind: 'set_up',
      status: 'waiting',
      returnUrl: 'https://acme.example/done',
      account: { externalRef: 'ada', kind: null },
      passkeys: [],
    });
    const key = passkey();
    const passkeyId = await addPasskey(sign, { tenantId: tenant.id, accountId: made.id, ...key });
    expect(await code(addPasskey(sign, { tenantId: tenant.id, accountId: made.id, ...key }))).toBe(
      'invalid_request',
    );
    const set = await sign.tx((tx) =>
      setUpAccount(tx, open, { kind: 'passkey', address, passkeyId }),
    );
    expect(set).toMatchObject({ kind: 'passkey', address });
    expect(set.setUpAt).toBeInstanceOf(Date);
    const [first] = await passkeysOf(sign, made.id);
    expect(first).toMatchObject({ id: passkeyId, credentialId: key.credentialId });
    expect(first!.signerSince).toBeInstanceOf(Date);
    expect(await getSigningRequest(api, tenant.id, request.id)).toMatchObject({
      status: 'confirmed',
      passkeyId,
    });
    const [ready] = await webhooks(tenant.id);
    expect(ready).toMatchObject({
      event_type: 'account.ready',
      payload: { account: { id: made.id, external_ref: 'ada', kind: 'passkey', address } },
    });

    // Once.
    expect(
      await code(
        sign.tx((tx) =>
          setUpAccount(tx, open, { kind: 'wallet', address: Keypair.random().publicKey() }),
        ),
      ),
    ).toBe('already_set_up');
    expect(
      await message(owner.query(`UPDATE customer_accounts SET address = '${contract()}'`)),
    ).toBe('an account is set up once');
    expect(await message(owner.query('UPDATE passkeys SET signer_since = now()'))).toBe(
      'a passkey becomes a signer once',
    );
    expect(await code(api.tx((tx) => askToSetUp(tx, tenant.id, made.id)))).toBe('already_set_up');
    expect(await message(owner.query('DELETE FROM customer_accounts'))).toBe(
      'rows of customer_accounts cannot be deleted',
    );
  });

  it('has a number at its business that never changes, and with it the address to be paid at', async () => {
    const { tenant } = await business();
    const other = await business('Other');
    const ada = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'ada'));
    const bola = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'bola'));
    const theirs = await api.tx((tx) => createCustomerAccount(tx, other.tenant.id, 'ada'));
    // As pooled customers' are: a sequence per business, with a random tail.
    const sequence = (id: bigint) => id / 1_000_000_000n;
    expect(sequence(ada.muxedId)).toBe(1n);
    expect(sequence(bola.muxedId)).toBe(2n);
    expect(sequence(theirs.muxedId)).toBe(1n);
    expect(ada.depositAddress).toBeNull();

    // Made: their account, with their number. W... for a passkey account, M... for a wallet.
    const { account } = await accountOf(tenant.id);
    expect(parseAddress(account.depositAddress!)).toMatchObject({
      kind: 'muxedContract',
      base: account.address,
      muxedId: account.muxedId,
    });
    const { token } = await api.tx((tx) => askToSetUp(tx, tenant.id, bola.id));
    const open = (await openSigningRequest(sign, token))!;
    const wallet = Keypair.random().publicKey();
    const set = await sign.tx((tx) => setUpAccount(tx, open, { kind: 'wallet', address: wallet }));
    expect(parseAddress(set.depositAddress!)).toMatchObject({
      kind: 'muxedAccount',
      base: wallet,
      muxedId: bola.muxedId,
    });
    const ready = (await webhooks(tenant.id)).find(
      (w) =>
        w.event_type === 'account.ready' && (w.payload.account as { id: string }).id === bola.id,
    );
    expect(ready?.payload.account).toMatchObject({
      deposit_address: set.depositAddress,
      muxed_id: bola.muxedId.toString(),
    });

    // It stays, and is nobody else's at the business.
    expect(
      await code(
        owner.query('UPDATE customer_accounts SET muxed_id = muxed_id + 1 WHERE id = $1', [ada.id]),
      ),
    ).toBe('23000');
    expect(
      await code(
        owner.query(
          `INSERT INTO customer_accounts (tenant_id, external_ref, muxed_id) VALUES ($1, 'copy', $2)`,
          [tenant.id, ada.muxedId.toString()],
        ),
      ),
    ).toBe('23505');
    expect(
      await code(
        owner.query(`INSERT INTO customer_accounts (tenant_id, external_ref) VALUES ($1, 'none')`, [
          tenant.id,
        ]),
      ),
    ).toBe('23502');
  });

  it('says what it is made of, and nothing else', async () => {
    const { tenant } = await business();
    const made = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'bo'));
    const key = passkey();
    const add = (k: Partial<typeof key>) =>
      message(addPasskey(sign, { tenantId: tenant.id, accountId: made.id, ...key, ...k }));
    expect(await add({ keyData: Buffer.concat([key.keyData, Buffer.from([1])]) })).toMatch(
      'passkeys_key_data',
    );
    const compressed = Buffer.concat([Buffer.from([2]), randomBytes(64)]);
    expect(
      await add({
        publicKey: compressed,
        keyData: Buffer.concat([compressed, sha256('sign.example.com'), key.credentialId]),
      }),
    ).toMatch('passkeys_public_key_check');
    // An account of the kind that it says.
    const open = (await openSigningRequest(
      sign,
      (
        await api.tx((tx) => askToSetUp(tx, tenant.id, made.id))
      ).token,
    ))!;
    expect(
      await message(
        sign.tx((tx) =>
          setUpAccount(tx, open, { kind: 'passkey', address: Keypair.random().publicKey() }),
        ),
      ),
    ).toMatch('customer_accounts_set_up');
    // Nobody makes one that is set up already.
    const { rows } = await owner.query<{ kind: string | null }>(
      `INSERT INTO customer_accounts (tenant_id, external_ref, kind, address, set_up_at, muxed_id)
       VALUES ($1, 'carol', 'wallet', $2, now(), 99) RETURNING kind`,
      [tenant.id, Keypair.random().publicKey()],
    );
    expect(rows[0]!.kind).toBeNull();
  });

  it('belongs to its business alone', async () => {
    const a = await business('A');
    const b = await business('B');
    const { account } = await accountOf(a.tenant.id);
    expect(await code(getCustomerAccount(api, b.tenant.id, account.id))).toBe('account_not_found');
    const { request } = await api.tx((tx) =>
      askForPayment(tx, a.tenant.id, account.id, {
        asset: 'USDC',
        amount: 5n,
        destination: Keypair.random().publicKey(),
      }),
    );
    expect(await code(getSigningRequest(api, b.tenant.id, request.id))).toBe('request_not_found');
    expect(await code(api.tx((tx) => cancelSigningRequest(tx, b.tenant.id, request.id)))).toBe(
      'request_not_found',
    );
    expect(
      await code(
        api.tx((tx) =>
          askForPayment(tx, b.tenant.id, account.id, {
            asset: 'USDC',
            amount: 5n,
            destination: Keypair.random().publicKey(),
          }),
        ),
      ),
    ).toBe('account_not_found');
    expect(await listCustomerAccounts(api, b.tenant.id, { limit: 10 })).toEqual([]);
    expect(await listSigningRequests(api, b.tenant.id, { limit: 10 })).toEqual([]);
  });

  it('lists newest first, a page at a time', async () => {
    const { tenant } = await business();
    for (const ref of ['a', 'b', 'c']) {
      await api.tx((tx) => createCustomerAccount(tx, tenant.id, ref));
    }
    const first = await listCustomerAccounts(api, tenant.id, { limit: 2 });
    expect(first.map((x) => x.externalRef)).toEqual(['c', 'b']);
    const next = await listCustomerAccounts(api, tenant.id, { limit: 2, before: first[1]!.id });
    expect(next.map((x) => x.externalRef)).toEqual(['a']);
    expect(
      (await listCustomerAccounts(api, tenant.id, { limit: 5, externalRef: 'b' })).map(
        (x) => x.externalRef,
      ),
    ).toEqual(['b']);
    expect(await listCustomerAccounts(api, tenant.id, { limit: 5, kind: 'passkey' })).toEqual([]);
    expect(await listCustomerAccounts(api, tenant.id, { limit: 5, kind: 'none' })).toHaveLength(3);
  });
});

describe('a payment that a customer approves', () => {
  it('is asked for by the business, of an account that the customer made', async () => {
    const { tenant, usdc } = await business();
    const made = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'not yet'));
    const to = Keypair.random().publicKey();
    const ask = (accountId: string, over: Record<string, unknown> = {}) =>
      api.tx((tx) =>
        askForPayment(tx, tenant.id, accountId, {
          asset: 'USDC',
          amount: 25_000_000n,
          destination: to,
          ...over,
        }),
      );
    expect(await code(ask(made.id))).toBe('not_set_up');
    const { account } = await accountOf(tenant.id);
    expect(await code(ask(account.id, { asset: 'EURC' }))).toBe('asset_not_found');
    expect(await code(ask(account.id, { amount: 0n }))).toBe('invalid_amount');
    expect(await code(ask(account.id, { destination: 'G123' }))).toBe('invalid_destination');
    expect(await code(ask(account.id, { destination: account.address }))).toBe(
      'invalid_destination',
    );
    expect(await code(ask(account.id, { destination: usdc.contract }))).toBe('invalid_destination');
    expect(await code(ask(account.id, { expiresIn: 59 }))).toBe('invalid_request');
    expect(await code(ask(account.id, { expiresIn: 8 * 86_400 }))).toBe('invalid_request');
    for (const returnUrl of [
      'http://acme.example/',
      'javascript:alert(1)',
      'https://user:pw@acme.example/',
      'https://acme.example/ x',
      'nothing',
    ]) {
      expect(await code(ask(account.id, { returnUrl })), returnUrl).toBe('invalid_request');
    }
    for (const returnUrl of ['https://acme.example/paid?x=1', 'http://localhost:3000/paid']) {
      expect(await code(ask(account.id, { returnUrl })), returnUrl).toBe('done');
    }

    const { request, token } = await ask(account.id);
    expect(request).toMatchObject({
      kind: 'payment',
      status: 'waiting',
      amount: 25_000_000n,
      destination: to,
      asset: { id: usdc.id, code: 'USDC', contract: usdc.contract, decimals: 7 },
    });
    expect((request.expiresAt.getTime() - request.createdAt.getTime()) / 60_000).toBeCloseTo(60, 3);
    const open = (await openSigningRequest(sign, token))!;
    expect(open.account.address).toBe(account.address);
    expect(open.passkeys).toHaveLength(1);
  });

  it('goes forward, and what was signed stays', async () => {
    const { tenant } = await business();
    const { account, passkeyId } = await accountOf(tenant.id);
    const to = Keypair.random().publicKey();
    const { request, token } = await api.tx((tx) =>
      askForPayment(tx, tenant.id, account.id, { asset: 'USDC', amount: 7n, destination: to }),
    );

    // Prepared, and prepared again while it waits.
    expect(
      await prepareSigningRequest(sign, request.id, {
        challenge: randomBytes(32),
        entry: 'first',
        expirationLedger: 100,
      }),
    ).toBe(true);
    const challenge = randomBytes(32);
    expect(
      await prepareSigningRequest(sign, request.id, {
        challenge,
        entry: 'unsigned',
        expirationLedger: 120,
        passkeyId,
      }),
    ).toBe(true);
    // The customer signed it: that is what will be sent.
    const hash = 'ab'.repeat(32);
    expect(await submitSigningRequest(sign, request.id, { entry: 'signed', txHash: hash })).toBe(
      true,
    );
    expect(await submitSigningRequest(sign, request.id, { entry: 'other' })).toBe(false);
    expect(
      await prepareSigningRequest(sign, request.id, { challenge: randomBytes(32), entry: 'again' }),
    ).toBe(false);
    for (const sql of [
      `UPDATE signing_requests SET entry = 'other' WHERE id = '${request.id}'`,
      `UPDATE signing_requests SET challenge = '\\x${'00'.repeat(32)}' WHERE id = '${request.id}'`,
      `UPDATE signing_requests SET expiration_ledger = 999 WHERE id = '${request.id}'`,
      `UPDATE signing_requests SET passkey_id = NULL WHERE id = '${request.id}'`,
    ]) {
      expect(await message(sign.query(sql)), sql).toBe('what was signed stays');
    }
    expect(
      await message(
        sign.query(`UPDATE signing_requests SET status = 'waiting' WHERE id = $1`, [request.id]),
      ),
    ).toBe('a request does not go from submitted to waiting');
    expect(await code(api.tx((tx) => cancelSigningRequest(tx, tenant.id, request.id)))).toBe(
      'request_closed',
    );
    expect(await submittedSigningRequests(sign, { quietFor: 0, limit: 10 })).toEqual([request.id]);

    const open = (await reopenSigningRequest(sign, request.id))!;
    expect(open).toMatchObject({
      status: 'submitted',
      entry: 'signed',
      expirationLedger: 120,
      challenge,
      txHash: hash,
    });
    const landed = 'cd'.repeat(32);
    await sign.tx((tx) => confirmPayment(tx, open, landed));
    expect(await getSigningRequest(api, tenant.id, request.id)).toMatchObject({
      status: 'confirmed',
      txHash: landed,
    });
    expect(
      await message(
        sign.query(`UPDATE signing_requests SET status = 'failed' WHERE id = $1`, [request.id]),
      ),
    ).toBe('a request does not go from confirmed to failed');
    const events = await webhooks(tenant.id);
    expect(events.map((e) => e.event_type)).toEqual(['account.ready', 'payment.confirmed']);
    expect(events[1]!.payload).toEqual({
      payment: {
        id: request.id,
        account_id: account.id,
        external_ref: account.externalRef,
        from: account.address,
        asset: expect.stringMatching(/^USDC:G/),
        amount: '7',
        destination: to,
        status: 'confirmed',
        tx_hash: landed,
        error: null,
        network_fee: null,
      },
    });
    expect(await openSigningRequest(sign, token)).toMatchObject({ status: 'confirmed' });
  });

  it('is called off by the business, or declined by the customer, while it waits', async () => {
    const { tenant } = await business();
    const { account } = await accountOf(tenant.id);
    const ask = () =>
      api.tx((tx) =>
        askForPayment(tx, tenant.id, account.id, {
          asset: 'USDC',
          amount: 1n,
          destination: Keypair.random().publicKey(),
        }),
      );
    const cancelled = await ask();
    expect(
      await api.tx((tx) => cancelSigningRequest(tx, tenant.id, cancelled.request.id)),
    ).toMatchObject({ status: 'cancelled' });
    expect(
      await prepareSigningRequest(sign, cancelled.request.id, { challenge: randomBytes(32) }),
    ).toBe(false);
    expect(await submitSigningRequest(sign, cancelled.request.id, { entry: 'x' })).toBe(false);

    // The signing service does not call it off, nor the API do what the customer did.
    const other = await ask();
    expect(
      await message(
        sign.query(`UPDATE signing_requests SET status = 'cancelled' WHERE id = $1`, [
          other.request.id,
        ]),
      ),
    ).toBe('that is for the other side to do');
    for (const status of ['submitted', 'confirmed', 'declined', 'failed', 'expired']) {
      expect(
        await message(
          api.query(`UPDATE signing_requests SET status = '${status}' WHERE id = $1`, [
            other.request.id,
          ]),
        ),
        status,
      ).toBe('that is for the other side to do');
    }

    const open = (await openSigningRequest(sign, other.token))!;
    await sign.tx((tx) => declinePayment(tx, open));
    expect(await getSigningRequest(api, tenant.id, other.request.id)).toMatchObject({
      status: 'declined',
    });
    const failing = await ask();
    await sign.tx(async (tx) =>
      failSigningRequest(tx, (await openSigningRequest(tx, failing.token))!, 'x'.repeat(5_000)),
    );
    const failed = await getSigningRequest(api, tenant.id, failing.request.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toHaveLength(1_000);
    expect((await webhooks(tenant.id)).map((e) => e.event_type)).toEqual([
      'account.ready',
      'payment.declined',
      'payment.failed',
    ]);
  });

  it('expires when its time is up', async () => {
    const { tenant } = await business();
    const { account } = await accountOf(tenant.id);
    const { request, token } = await api.tx((tx) =>
      askForPayment(tx, tenant.id, account.id, {
        asset: 'USDC',
        amount: 1n,
        destination: Keypair.random().publicKey(),
        expiresIn: 60,
      }),
    );
    await owner.tx(async (tx) => {
      await tx.query('ALTER TABLE signing_requests DISABLE TRIGGER USER');
      await tx.query(
        `UPDATE signing_requests SET created_at = created_at - interval '2 minutes',
                expires_at = expires_at - interval '2 minutes' WHERE id = $1`,
        [request.id],
      );
      await tx.query('ALTER TABLE signing_requests ENABLE TRIGGER USER');
    });
    expect((await getSigningRequest(api, tenant.id, request.id)).status).toBe('expired');
    const open = (await openSigningRequest(sign, token))!;
    expect(open.status).toBe('expired');
    expect(await prepareSigningRequest(sign, request.id, { challenge: randomBytes(32) })).toBe(
      false,
    );
    expect(await code(sign.tx((tx) => declinePayment(tx, open)))).toBe('request_closed');
    expect(await code(api.tx((tx) => cancelSigningRequest(tx, tenant.id, request.id)))).toBe(
      'request_closed',
    );
    expect(await expireSigningRequests(sign)).toBe(1);
    expect(await expireSigningRequests(sign)).toBe(0);
    const { rows } = await owner.query<{ status: string }>(
      'SELECT status FROM signing_requests WHERE id = $1',
      [request.id],
    );
    expect(rows[0]!.status).toBe('expired');
  });
});

describe('a backup device', () => {
  it('is added to a passkey account, once the customer approved it', async () => {
    const { tenant } = await business();
    const { account, token: setUpToken } = await accountOf(tenant.id);
    const wallet = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'wallet'));
    const opened = (await openSigningRequest(
      sign,
      (
        await api.tx((tx) => askToSetUp(tx, tenant.id, wallet.id))
      ).token,
    ))!;
    await sign.tx((tx) =>
      setUpAccount(tx, opened, { kind: 'wallet', address: Keypair.random().publicKey() }),
    );
    expect(await code(api.tx((tx) => askForDevice(tx, tenant.id, wallet.id)))).toBe(
      'invalid_request',
    );

    const { request, token } = await api.tx((tx) => askForDevice(tx, tenant.id, account.id));
    expect((request.expiresAt.getTime() - request.createdAt.getTime()) / 3_600_000).toBeCloseTo(
      24,
      3,
    );
    const open = (await openSigningRequest(sign, token))!;
    const backup = passkey();
    const backupId = await addPasskey(sign, {
      tenantId: tenant.id,
      accountId: account.id,
      ...backup,
    });
    expect(
      await prepareSigningRequest(sign, request.id, {
        challenge: randomBytes(32),
        entry: 'add_signer',
        expirationLedger: 50,
        passkeyId: backupId,
      }),
    ).toBe(true);
    expect(await submitSigningRequest(sign, request.id, { entry: 'signed add_signer' })).toBe(true);
    await sign.tx(async (tx) =>
      confirmDevice(tx, (await reopenSigningRequest(tx, open.id))!, 'ef'.repeat(32)),
    );
    const passkeys = await passkeysOf(sign, account.id);
    expect(passkeys.map((p) => p.signerSince !== null)).toEqual([true, true]);
    expect((await webhooks(tenant.id)).at(-1)).toMatchObject({
      event_type: 'device.added',
      payload: { account: { id: account.id }, passkeys: 2 },
    });

    // Right after the account was made, the signing page may ask for one too: for an hour.
    const setUp = (await openSigningRequest(sign, setUpToken))!;
    const asked = await askForDeviceAfterSetUp(sign, setUp);
    expect(await openSigningRequest(sign, asked)).toMatchObject({
      kind: 'add_device',
      status: 'waiting',
      accountId: account.id,
    });
    // But nothing else, and for no longer.
    const insert = (kind: string, hours: number) =>
      message(
        sign.query(
          `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5))`,
          [tenant.id, account.id, kind, randomBytes(32), hours],
        ),
      );
    expect(await insert('set_up', 1)).toBe(
      'the signing service asks for nothing but a backup device, for an hour',
    );
    expect(await insert('add_device', 2)).toBe(
      'the signing service asks for nothing but a backup device, for an hour',
    );
    expect(
      await message(
        sign.query(
          `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash, asset_id,
                                         amount, destination, expires_at)
           SELECT $1, $2, 'payment', $3, id, 1, $4, now() + interval '1 minute' FROM assets`,
          [tenant.id, account.id, randomBytes(32), Keypair.random().publicKey()],
        ),
      ),
    ).toMatch(/permission denied/);
  });
});

describe('an allowance', () => {
  const shop = contract();
  const spender = Keypair.random().publicKey();
  const asking = (tenantId: string, accountId: string, over: Record<string, unknown> = {}) =>
    api.tx((tx) =>
      askForAllowance(tx, tenantId, accountId, {
        asset: 'USDC',
        amount: 50_000_000n,
        periodSeconds: 30 * 86_400,
        destination: shop,
        spender,
        ...over,
      }),
    );
  /** What the signing service does once the customer approved it, up to the network's answer. */
  const signed = async (id: string) => {
    expect(
      await prepareSigningRequest(sign, id, {
        challenge: randomBytes(32),
        entry: 'add_context_rule',
        expirationLedger: 50,
      }),
    ).toBe(true);
    expect(await submitSigningRequest(sign, id, { entry: 'signed' })).toBe(true);
    return (await reopenSigningRequest(sign, id))!;
  };

  it('is asked of a passkey account, with limits that the network takes', async () => {
    const { tenant, usdc } = await business();
    const waiting = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'not yet'));
    expect(await code(asking(tenant.id, waiting.id))).toBe('not_set_up');
    const wallet = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'wallet'));
    const opened = (await openSigningRequest(
      sign,
      (
        await api.tx((tx) => askToSetUp(tx, tenant.id, wallet.id))
      ).token,
    ))!;
    await sign.tx((tx) =>
      setUpAccount(tx, opened, { kind: 'wallet', address: Keypair.random().publicKey() }),
    );
    expect(await message(asking(tenant.id, wallet.id))).toMatch(/passkey accounts/);
    expect(await code(asking(tenant.id, wallet.id))).toBe('invalid_request');

    const { account } = await accountOf(tenant.id);
    const hour = 3_600_000;
    for (const [over, expected] of [
      [{ amount: 0n }, 'invalid_amount'],
      [{ perPeriod: 49_999_999n }, 'invalid_amount'],
      [{ periodSeconds: 3_599 }, 'invalid_request'],
      [{ periodSeconds: 31_536_001 }, 'invalid_request'],
      [{ periodSeconds: 3_600.5 }, 'invalid_request'],
      [{ spender: contract() }, 'invalid_request'],
      [{ spender: 'G123' }, 'invalid_request'],
      [{ validUntil: new Date(Date.now() + hour / 2) }, 'invalid_request'],
      [{ validUntil: new Date(Date.now() + 11 * 365 * 24 * hour) }, 'invalid_request'],
      [{ destination: account.address }, 'invalid_destination'],
      [{ destination: usdc.contract }, 'invalid_destination'],
      [{ asset: 'EURC' }, 'asset_not_found'],
    ] as const) {
      expect(
        await code(asking(tenant.id, account.id, over)),
        JSON.stringify(Object.keys(over)),
      ).toBe(expected);
    }

    const until = new Date(Date.now() + 30 * 24 * hour);
    const { request, token } = await asking(tenant.id, account.id, { validUntil: until });
    expect(request).toMatchObject({
      kind: 'allowance',
      status: 'waiting',
      amount: 50_000_000n,
      perPeriod: 50_000_000n,
      periodSeconds: 2_592_000,
      destination: shop,
      spender,
      validUntil: until,
      ruleId: null,
    });
    expect((request.expiresAt.getTime() - request.createdAt.getTime()) / hour).toBeCloseTo(24, 3);
    expect(await getAllowance(api, tenant.id, request.id)).toMatchObject({
      status: 'waiting',
      perPeriod: 50_000_000n,
      ruleId: null,
      endedAt: null,
    });
    const second = await asking(tenant.id, account.id, { perPeriod: 100_000_000n });
    expect(
      (await listAllowances(api, tenant.id, account.id, { limit: 10 })).map((a) => a.id),
    ).toEqual([second.request.id, request.id]);
    // A payment is none, and an allowance of another business is none of this one's.
    const other = await business('Other');
    expect(await code(getAllowance(api, other.tenant.id, request.id))).toBe('request_not_found');
    const paid = await api.tx((tx) =>
      askForPayment(tx, tenant.id, account.id, {
        asset: 'USDC',
        amount: 1n,
        destination: Keypair.random().publicKey(),
      }),
    );
    expect(await code(getAllowance(api, tenant.id, paid.request.id))).toBe('request_not_found');
    expect((await openSigningRequest(sign, token))?.kind).toBe('allowance');
  });

  it('is active once its rule is on the network, and ended once the customer ends it', async () => {
    const { tenant } = await business();
    const { account } = await accountOf(tenant.id);
    const { request } = await asking(tenant.id, account.id);
    expect(await code(api.tx((tx) => askToEndAllowance(tx, tenant.id, request.id)))).toBe(
      'request_closed',
    );
    const open = await signed(request.id);
    // Confirmed only with its rule.
    expect(
      await message(
        sign.query(`UPDATE signing_requests SET status = 'confirmed' WHERE id = $1`, [request.id]),
      ),
    ).toMatch(/signing_requests_payment/);
    const active = await sign.tx((tx) => confirmAllowance(tx, open, 'ab'.repeat(32), 3));
    expect(active).toMatchObject({ status: 'active', ruleId: 3, txHash: 'ab'.repeat(32) });
    expect((await webhooks(tenant.id)).at(-1)).toMatchObject({
      event_type: 'allowance.active',
      payload: {
        allowance: {
          allowance_id: request.id,
          account_id: account.id,
          status: 'active',
          asset: expect.stringMatching(/^USDC:G/),
          amount: '50000000',
          per_period: '50000000',
          period_seconds: 2_592_000,
          destination: shop,
          spender,
          valid_until: null,
          rule_id: 3,
          tx_hash: 'ab'.repeat(32),
        },
      },
    });
    // The rule stays what the network said.
    expect(
      await message(
        sign.query('UPDATE signing_requests SET rule_id = 4 WHERE id = $1', [request.id]),
      ),
    ).toMatch(/does not go from confirmed|written down once/);

    // The business cannot ask to remove any other rule, nor have a request start out with one.
    const insert = (kind: string, rule: number, allowanceId: string | null) =>
      message(
        api.query(
          `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash, rule_id,
                                         allowance_id, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour')`,
          [tenant.id, account.id, kind, randomBytes(32), rule, allowanceId],
        ),
      );
    expect(await insert('end_allowance', 0, request.id)).not.toBe('done');
    expect(await insert('end_allowance', 4, request.id)).toBe(
      'only an allowance that is active is ended, by removing its own rule',
    );
    expect(await insert('add_device', 3, null)).toBe(
      'a request starts out waiting, and nothing done',
    );
    const elsewhere = await accountOf(tenant.id);
    expect(
      await message(
        api.query(
          `INSERT INTO signing_requests (tenant_id, customer_account_id, kind, token_hash, rule_id,
                                         allowance_id, expires_at)
           VALUES ($1, $2, 'end_allowance', $3, 3, $4, now() + interval '1 hour')`,
          [tenant.id, elsewhere.account.id, randomBytes(32), request.id],
        ),
      ),
    ).toBe('only an allowance that is active is ended, by removing its own rule');

    // Ending it: declined, it stays; confirmed, it is ended.
    const kept = await api.tx((tx) => askToEndAllowance(tx, tenant.id, request.id));
    expect(kept.request).toMatchObject({
      kind: 'end_allowance',
      ruleId: 3,
      allowanceId: request.id,
    });
    const before = (await webhooks(tenant.id)).length;
    await sign.tx(async (tx) =>
      declineSigningRequest(tx, (await openSigningRequest(tx, kept.token))!),
    );
    expect(await webhooks(tenant.id)).toHaveLength(before);
    expect((await getAllowance(api, tenant.id, request.id)).status).toBe('active');

    const { request: end } = await api.tx((tx) =>
      askToEndAllowance(tx, tenant.id, request.id, { returnUrl: 'https://acme.example/x' }),
    );
    const ending = await signed(end.id);
    await sign.tx((tx) => confirmEndAllowance(tx, ending, 'cd'.repeat(32)));
    const ended = await getAllowance(api, tenant.id, request.id);
    expect(ended).toMatchObject({ status: 'ended', endTxHash: 'cd'.repeat(32), ruleId: 3 });
    expect(ended.endedAt).toBeInstanceOf(Date);
    expect((await webhooks(tenant.id)).at(-1)).toMatchObject({
      event_type: 'allowance.ended',
      payload: { allowance: { allowance_id: request.id, status: 'ended', rule_id: 3 } },
    });
    expect(await code(api.tx((tx) => askToEndAllowance(tx, tenant.id, request.id)))).toBe(
      'request_closed',
    );
    expect(await insert('end_allowance', 3, request.id)).toBe(
      'only an allowance that is active is ended, by removing its own rule',
    );
  });

  it('is declined, or fails, and the business is told', async () => {
    const { tenant } = await business();
    const { account } = await accountOf(tenant.id);
    const declined = await asking(tenant.id, account.id);
    await sign.tx(async (tx) =>
      declineSigningRequest(tx, (await openSigningRequest(tx, declined.token))!),
    );
    expect((await getAllowance(api, tenant.id, declined.request.id)).status).toBe('declined');
    expect((await webhooks(tenant.id)).at(-1)).toMatchObject({
      event_type: 'allowance.declined',
      payload: { allowance: { allowance_id: declined.request.id, status: 'declined' } },
    });
    const failed = await asking(tenant.id, account.id);
    const open = await signed(failed.request.id);
    await sign.tx((tx) => failSigningRequest(tx, open, 'The network refused it'));
    expect((await webhooks(tenant.id)).at(-1)).toMatchObject({
      event_type: 'allowance.failed',
      payload: {
        allowance: {
          allowance_id: failed.request.id,
          status: 'failed',
          error: 'The network refused it',
          rule_id: null,
        },
      },
    });
    // A payment is declined as before, and nothing else is declined that asks for nothing.
    expect(await code(sign.tx(async (tx) => declinePayment(tx, open)))).toBe('invalid_request');
    const setUp = await api.tx(async (tx) =>
      askToSetUp(tx, tenant.id, (await createCustomerAccount(tx, tenant.id, 'new')).id),
    );
    expect(
      await code(
        sign.tx(async (tx) =>
          declineSigningRequest(tx, (await openSigningRequest(tx, setUp.token))!),
        ),
      ),
    ).toBe('invalid_request');
  });

  it('is asked for, read and ended through the API', async () => {
    const { tenant } = await business();
    const { account } = await accountOf(tenant.id);
    const { key } = await createApiKey(owner, {
      tenantId: tenant.id,
      name: 't',
      scopes: ['read', 'write'],
    });
    const app = await buildServer({
      db: api,
      networkPassphrase: 'Test SDF Network ; September 2015',
      logger: pino({ level: 'silent' }),
      signingPageUrl: 'https://sign.example.com',
    });
    try {
      const call = async (method: 'GET' | 'POST', url: string, body?: unknown, idem?: string) => {
        const r = await app.inject({
          method,
          url,
          headers: {
            authorization: `Bearer ${key}`,
            ...(idem && { 'idempotency-key': idem }),
          },
          ...(body !== undefined && { payload: body as Record<string, unknown> }),
        });
        return { status: r.statusCode, body: r.json() };
      };
      const asked = {
        asset: 'USDC',
        amount: '50000000',
        period_seconds: 2_592_000,
        destination: shop,
        spender,
        valid_until: '2027-06-01T00:00:00Z',
        return_url: 'https://acme.example/back',
      };
      const made = await call('POST', `/v1/accounts/${account.id}/allowances`, asked, 'sub-1');
      expect(made).toMatchObject({
        status: 201,
        body: {
          account_id: account.id,
          status: 'waiting',
          url: expect.stringMatching(/^https:\/\/sign\.example\.com\/s\/[A-Za-z0-9_-]{43}$/),
          asset: expect.stringMatching(/^USDC:G/),
          amount: '50000000',
          per_period: '50000000',
          period_seconds: 2_592_000,
          destination: shop,
          spender,
          valid_until: '2027-06-01T00:00:00.000Z',
          rule_id: null,
          tx_hash: null,
        },
      });
      const id = made.body.allowance_id as string;
      // Asked again with the same key: the same allowance, without its link.
      expect(
        await call('POST', `/v1/accounts/${account.id}/allowances`, asked, 'sub-1'),
      ).toMatchObject({
        status: 201,
        body: { allowance_id: id, url: null },
      });
      for (const wrong of [
        { ...asked, period_seconds: 60 },
        { ...asked, spender: contract() },
        { ...asked, valid_until: 'tomorrow' },
        { ...asked, amount: '0' },
        { ...asked, extra: 1 },
      ]) {
        expect(
          (await call('POST', `/v1/accounts/${account.id}/allowances`, wrong, `w${Math.random()}`))
            .status,
        ).toBe(400);
      }
      expect(await call('GET', `/v1/allowances/${id}`)).toMatchObject({
        status: 200,
        body: { allowance_id: id, status: 'waiting', url: null },
      });
      expect(await call('GET', `/v1/accounts/${account.id}/allowances`)).toMatchObject({
        status: 200,
        body: { data: [{ allowance_id: id }], next_cursor: null },
      });
      expect(await call('POST', `/v1/allowances/${id}/end-links`, {}, 'end-0')).toMatchObject({
        status: 409,
        body: { error: { code: 'request_closed' } },
      });
      await sign.tx(async (tx) => confirmAllowance(tx, await signed(id), 'ab'.repeat(32), 1));
      expect((await call('GET', `/v1/allowances/${id}`)).body).toMatchObject({
        status: 'active',
        rule_id: 1,
        tx_hash: 'ab'.repeat(32),
      });
      expect(await call('POST', `/v1/allowances/${id}/end-links`, {}, 'end-1')).toMatchObject({
        status: 201,
        body: {
          kind: 'end_allowance',
          allowance_id: id,
          account_id: account.id,
          status: 'waiting',
          url: expect.stringMatching(/^https:\/\/sign\.example\.com\/s\//),
        },
      });
      expect((await call('GET', `/v1/allowances/${randomBytes(16).toString('hex')}`)).status).toBe(
        404,
      );
    } finally {
      await app.close();
    }
  });
});

describe('the signing service', () => {
  it('reports what customers did, and nothing else', async () => {
    const { tenant } = await business();
    const report = (type: string) =>
      message(
        sign.query(`INSERT INTO outbox (tenant_id, event_type, payload) VALUES ($1, $2, '{}')`, [
          tenant.id,
          type,
        ]),
      );
    for (const type of ['deposit.credited', 'withdrawal.confirmed', 'reconciliation.mismatch']) {
      expect(await report(type), type).toBe(`${type} cannot be reported from here`);
    }
    expect(await report('payment.confirmed')).toBe('done');
    for (const type of [
      'allowance.active',
      'allowance.ended',
      'allowance.declined',
      'allowance.failed',
    ]) {
      expect(await report(type), type).toBe('done');
    }
    // It reads nothing of the books, nor any secret.
    for (const sql of [
      'SELECT 1 FROM ledger_entries',
      'SELECT 1 FROM customers',
      'SELECT webhook_secret FROM tenants',
      'SELECT hash FROM api_keys',
      'SELECT sealed FROM operator_keys',
      'SELECT payload FROM outbox',
      'UPDATE customer_accounts SET external_ref = 1',
    ]) {
      expect(await code(sign.query(sql)), sql).toBe('42501');
    }
  });

  it('can only see through what was asked', async () => {
    const { tenant } = await business();
    const made = await api.tx((tx) => createCustomerAccount(tx, tenant.id, 'eve'));
    const { request } = await api.tx((tx) => askToSetUp(tx, tenant.id, made.id));
    const fake: OpenSigningRequest = {
      ...request,
      businessName: 'Acme',
      account: made,
      passkeys: [],
      challenge: null,
      entry: null,
      expirationLedger: null,
    };
    await sign.tx((tx) =>
      setUpAccount(tx, fake, { kind: 'wallet', address: Keypair.random().publicKey() }),
    );
    expect(await code(sign.tx((tx) => confirmPayment(tx, fake, 'aa'.repeat(32))))).toBe(
      'request_closed',
    );
  });
});

describe('what arrives in customers’ accounts', () => {
  const seen = (
    to: string,
    contract: string,
    n: number,
    over: Partial<Parameters<ReturnType<typeof accountWatchStore>['record']>[2][number]> = {},
  ) => ({
    eventId: `${String(n).padStart(19, '0')}-0000000000`,
    contract,
    to,
    from: Keypair.random().publicKey(),
    amount: 25_000_000n,
    toMuxedId: null,
    txHash: `${n}`.padStart(64, 'a'),
    ledger: n,
    closedAt: new Date(1_800_000_000_000 + n * 5_000),
    ...over,
  });

  it('is kept for the business whose customer it is, once, and reported', async () => {
    const a = await business('A');
    const b = await business('B');
    const watch = accountWatchStore(as('ingestor'));
    expect(await watch.position()).toEqual({ cursor: '', ledger: 0 });
    // Nobody holds an account yet: nothing to watch.
    expect(await watch.contracts()).toEqual([]);
    const { account } = await accountOf(a.tenant.id);
    expect(await watch.contracts()).toEqual([a.usdc.contract]);

    // A wallet that is the account of a customer of both businesses.
    const wallet = Keypair.random().publicKey();
    for (const tenant of [a.tenant.id, b.tenant.id]) {
      const made = await api.tx((tx) => createCustomerAccount(tx, tenant, 'shared'));
      const open = (await openSigningRequest(
        sign,
        (
          await api.tx((tx) => askToSetUp(tx, tenant, made.id))
        ).token,
      ))!;
      await sign.tx((tx) => setUpAccount(tx, open, { kind: 'wallet', address: wallet }));
    }
    expect((await watch.contracts()).sort()).toEqual([a.usdc.contract, b.usdc.contract].sort());

    const start = '0000000000000000001-0000000000';
    const position = await watch.position();
    await watch.record(position.cursor, { cursor: start, ledger: 1 }, []);
    const deposits = [
      seen(account.address!, a.usdc.contract, 10, { from: null }),
      // Of an asset that the business does not list: not its business.
      seen(account.address!, b.usdc.contract, 11),
      // Nobody's.
      seen(Keypair.random().publicKey(), a.usdc.contract, 12),
      seen(wallet, a.usdc.contract, 13),
      seen(wallet, b.usdc.contract, 14, { toMuxedId: 42n }),
    ];
    const next = { cursor: '0000000000000000020-0000000000', ledger: 20 };
    expect(await watch.record(start, next, deposits)).toBe(3);
    expect(await watch.position()).toEqual(next);
    // The same again, from where it was: refused, as somebody moved it.
    await expect(watch.record(start, next, deposits)).rejects.toThrow('moved');
    // And seen again from where it is now, kept once.
    expect(await watch.record(next.cursor, next, deposits)).toBe(0);

    const ofA = await listAccountDeposits(api, a.tenant.id, account.id, { limit: 10 });
    expect(ofA.map((d) => [d.ledger, d.from, d.amount])).toEqual([[10, null, 25_000_000n]]);
    const sharedA = await listCustomerAccounts(api, a.tenant.id, {
      limit: 5,
      externalRef: 'shared',
    });
    const sharedB = await listCustomerAccounts(api, b.tenant.id, {
      limit: 5,
      externalRef: 'shared',
    });
    expect(
      (await listAccountDeposits(api, a.tenant.id, sharedA[0]!.id, { limit: 10 })).map(
        (d) => d.ledger,
      ),
    ).toEqual([13]);
    const [ofB] = await listAccountDeposits(api, b.tenant.id, sharedB[0]!.id, { limit: 10 });
    expect(ofB).toMatchObject({ ledger: 14, toMuxedId: 42n, asset: { contract: b.usdc.contract } });
    // Each business sees its own.
    expect(await code(listAccountDeposits(api, b.tenant.id, account.id, { limit: 10 }))).toBe(
      'account_not_found',
    );

    const events = (await webhooks(a.tenant.id)).filter((e) => e.event_type === 'deposit.received');
    expect(events).toHaveLength(2);
    expect(events[0]!.payload).toEqual({
      deposit: {
        id: ofA[0]!.id,
        account_id: account.id,
        external_ref: account.externalRef,
        address: account.address,
        asset: expect.stringMatching(/^USDC:G/),
        asset_contract: a.usdc.contract,
        amount: '25000000',
        from: null,
        to_muxed_id: null,
        tx_hash: deposits[0]!.txHash,
        ledger: 10,
        closed_at: deposits[0]!.closedAt.toISOString(),
      },
    });
  });

  it('stays as it was seen, and the watch only goes forward', async () => {
    const a = await business('A');
    const { account } = await accountOf(a.tenant.id);
    const watch = accountWatchStore(as('ingestor'));
    const at = { cursor: '0000000000000000030-0000000000', ledger: 30 };
    await watch.record('', at, [seen(account.address!, a.usdc.contract, 25)]);
    for (const sql of ['UPDATE account_deposits SET amount = 1', 'DELETE FROM account_deposits']) {
      expect(await message(owner.query(sql)), sql).toMatch(/cannot be (changed|deleted)/);
    }
    expect(
      await message(
        as('ingestor').query('UPDATE account_watch SET ledger_seq = 29, cursor = $1', [at.cursor]),
      ),
    ).toBe('the watch does not go back');
    // Only the ingestor keeps them, and reports them.
    for (const role of ['api', 'sign', 'withdrawals'] as const) {
      expect(
        await code(
          as(role).query(
            `INSERT INTO account_deposits (tenant_id, customer_account_id, asset_id, event_id, amount,
                                           tx_hash, ledger_seq, closed_at)
             VALUES ($1, $2, $3, '0000000000000000031-0000000000', 1, $4, 31, now())`,
            [a.tenant.id, account.id, a.usdc.id, 'b'.repeat(64)],
          ),
        ),
        role,
      ).toBe('42501');
    }
    expect(
      await message(
        as('sign').query(
          `INSERT INTO outbox (tenant_id, event_type, payload) VALUES ($1, 'deposit.received', '{}')`,
          [a.tenant.id],
        ),
      ),
    ).toBe('deposit.received cannot be reported from here');
  });
});

describe('the fee account of a business', () => {
  it('is one per business, sealed, and shows only its address', async () => {
    const a = await business('A');
    const b = await business('B');
    const box = new SecretBox('55'.repeat(32));
    expect((await businessesWithoutFeeAccounts(sign)).sort()).toEqual(
      [a.tenant.id, b.tenant.id].sort(),
    );
    const key = Keypair.random();
    const store = (tenantId: string, k = key) =>
      storeFeeAccount(sign, box, { tenantId, publicKey: k.publicKey(), secret: k.secret() });
    expect(await store(a.tenant.id)).toBe(true);
    expect(await store(a.tenant.id, Keypair.random())).toBe(false);
    // An address pays for one business.
    expect(await code(store(b.tenant.id))).toBe('23505');
    expect(await businessesWithoutFeeAccounts(sign)).toEqual([b.tenant.id]);
    expect(await openFeeAccount(sign, box, a.tenant.id)).toEqual({
      publicKey: key.publicKey(),
      secret: key.secret(),
    });
    expect(await openFeeAccount(sign, box, b.tenant.id)).toBeNull();
    await expect(
      openFeeAccount(sign, new SecretBox('66'.repeat(32)), a.tenant.id),
    ).rejects.toThrow();
    // Sealed to its business: moved to another, it does not open.
    await owner.query('ALTER TABLE fee_accounts DISABLE TRIGGER USER');
    const other = Keypair.random();
    await owner.query(
      `INSERT INTO fee_accounts (tenant_id, public_key, sealed)
       SELECT $1, $2, sealed FROM fee_accounts WHERE tenant_id = $3`,
      [b.tenant.id, other.publicKey(), a.tenant.id],
    );
    await owner.query('ALTER TABLE fee_accounts ENABLE TRIGGER USER');
    await expect(openFeeAccount(sign, box, b.tenant.id)).rejects.toThrow();

    // The API shows where to send XLM, and nothing else.
    expect(await feeAccountOf(api, a.tenant.id)).toMatchObject({ address: key.publicKey() });
    expect(await code(api.query('SELECT sealed FROM fee_accounts'))).toBe('42501');
    for (const role of [
      'ingestor',
      'withdrawals',
      'webhooks',
      'reconciler',
      'onboarding',
    ] as const) {
      expect(await code(as(role).query('SELECT public_key FROM fee_accounts')), role).toBe('42501');
    }
    // It stays what it is.
    expect(
      await message(
        owner.query(`UPDATE fee_accounts SET public_key = $1`, [Keypair.random().publicKey()]),
      ),
    ).toBe('fee_accounts cannot be changed like that');
    expect(await message(owner.query('DELETE FROM fee_accounts'))).toBe(
      'rows of fee_accounts cannot be deleted',
    );
  });

  it('runs low, and the business is told: by the signing service alone', async () => {
    const a = await business('A');
    const report = (role: 'sign' | 'api') =>
      code(
        as(role).query(
          `INSERT INTO outbox (tenant_id, event_type, subject, payload) VALUES ($1, 'fees.low', 'x', '{}')`,
          [a.tenant.id],
        ),
      );
    expect(await report('sign')).toBe('done');
    expect(await report('api')).toBe('23000');
  });
});

describe('who pays the network fees', () => {
  it('is the business, unless it says otherwise; and what a customer signed to pay stays', async () => {
    const a = await business('A');
    expect(await networkFeesPaidBy(sign, a.tenant.id)).toBe('business');
    await api.tx((tx) => setNetworkFeesPaidBy(tx, a.tenant.id, 'customer', 'api_key:test'));
    expect(await networkFeesPaidBy(sign, a.tenant.id)).toBe('customer');
    await api.tx((tx) => setNetworkFeesPaidBy(tx, a.tenant.id, 'business', 'api_key:test'));
    expect(await networkFeesPaidBy(api, a.tenant.id)).toBe('business');
    expect(
      await code(
        api.tx((tx) => setNetworkFeesPaidBy(tx, a.tenant.id, 'nobody' as 'business', 'x')),
      ),
    ).toBe('invalid_request');
    const { rows } = await owner.query<{ action: string; detail: { paid_by: string } }>(
      `SELECT action, detail FROM audit_log WHERE tenant_id = $1 AND action = 'network_fees.set'
        ORDER BY id`,
      [a.tenant.id],
    );
    expect(rows.map((r) => r.detail.paid_by)).toEqual(['customer', 'business']);
    // It is the business's to say, not the signing service's.
    expect(
      await code(
        sign.query(`UPDATE network_fees SET paid_by = 'customer' WHERE tenant_id = $1`, [
          a.tenant.id,
        ]),
      ),
    ).toBe('42501');
    expect(await message(owner.query('DELETE FROM network_fees'))).toBe(
      'rows of network_fees cannot be deleted',
    );

    // The fee is in what the customer signs, and stays with it.
    const { account } = await accountOf(a.tenant.id);
    const { request } = await api.tx((tx) =>
      askForPayment(tx, a.tenant.id, account.id, {
        asset: 'USDC',
        amount: 5n,
        destination: Keypair.random().publicKey(),
      }),
    );
    expect(
      await prepareSigningRequest(sign, request.id, {
        challenge: randomBytes(32),
        entry: 'forwarded',
        expirationLedger: 50,
        networkFee: 400_000n,
      }),
    ).toBe(true);
    expect((await getSigningRequest(api, a.tenant.id, request.id)).networkFee).toBe(400_000n);
    await submitSigningRequest(sign, request.id, { entry: 'signed' });
    expect(
      await message(
        sign.query('UPDATE signing_requests SET network_fee = 1 WHERE id = $1', [request.id]),
      ),
    ).toBe('what was signed stays');
    expect(
      await code(
        api.query('UPDATE signing_requests SET network_fee = 1 WHERE id = $1', [request.id]),
      ),
    ).toBe('42501');
  });
});
