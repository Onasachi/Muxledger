import { randomUUID } from 'node:crypto';
import { type ApiServer, buildServer } from '@muxledger/api';
import {
  adjust,
  checkInvariants,
  createApiKey,
  createAsset,
  type Database,
  pauseWithdrawals,
  recordIgnored,
  recordReconciliation,
  revokeApiKey,
  type Scope,
  SecretBox,
  setAssetEnabled,
  setWebhook,
  sha256,
  updateTenant,
} from '@muxledger/core';
import { encodeMuxedContract } from '@muxledger/stellar';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDatabase, type RoleName } from '../helpers/db.js';
import { accountAddress, Books, contractId } from '../helpers/fixtures.js';

const PASSPHRASE = 'Test Network';
let db: Database;
let drop: () => Promise<void>;
/** What the API itself has. */
let apiDb: Database;
let app: ApiServer;
const logs: string[] = [];

beforeAll(async () => {
  let as: (role: RoleName) => Database;
  ({ db, as, drop } = await createDatabase(inject('databaseUrl')));
  apiDb = as('api');
  app = await buildServer({
    db: apiDb,
    networkPassphrase: PASSPHRASE,
    logger: pino({ level: 'info' }, { write: (line: string) => void logs.push(line) }),
    rateLimitPerMinute: 100_000,
    publicPay: true,
  });
});
afterAll(async () => {
  expect(await checkInvariants(db)).toEqual([]);
  await app.close();
  await drop();
});

let books: Books;
let key: string;
beforeEach(async () => {
  books = await Books.create(db);
  key = await newKey(books, ['read', 'write', 'withdraw']);
});

async function newKey(b: Books, scopes: Scope[]): Promise<string> {
  return (await createApiKey(db, { tenantId: b.tenant.id, name: 'test', scopes })).key;
}

async function call(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  options: { body?: unknown; key?: string | null; idem?: string | null; raw?: string } = {},
) {
  const { body, idem = randomUUID(), raw } = options;
  const token = options.key === undefined ? key : options.key;
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(token !== null && { authorization: `Bearer ${token}` }),
      ...(method !== 'GET' && idem !== null && { 'idempotency-key': idem }),
      ...((body !== undefined || raw !== undefined) && { 'content-type': 'application/json' }),
    },
    ...(raw !== undefined
      ? { payload: raw }
      : body !== undefined && { payload: JSON.stringify(body) }),
  });
  return {
    status: response.statusCode,
    body: response.body ? response.json() : null,
    headers: response.headers,
  };
}

const newCustomer = async (ref = `user_${randomUUID()}`) =>
  (await call('POST', '/v1/customers', { body: { external_ref: ref } })).body as {
    customer_id: string;
    address_w: string;
    muxed_id: string;
  };
const fund = async (customerId: string, amount: bigint) => {
  const { muxed_id } = (await call('GET', `/v1/customers/${customerId}`)).body;
  await books.ingest([books.event({ amount, toMuxedId: BigInt(muxed_id) })]);
};

describe('authentication', () => {
  it.each([null, '', 'nope', 'mxl_wrong', 'mxl_'])('refuses key %s', async (bad) => {
    const r = await call('GET', '/v1/customers', { key: bad });
    expect(r).toMatchObject({ status: 401, body: { error: { code: 'unauthorized' } } });
  });

  it('enforces scopes', async () => {
    const read = await newKey(books, ['read']);
    const write = await newKey(books, ['write']);
    const c = await newCustomer();
    const payout = {
      customer_id: c.customer_id,
      asset: 'USDC',
      amount: '1',
      destination: accountAddress(),
    };
    const cases: [string, 'GET' | 'POST', string, unknown][] = [
      [read, 'POST', '/v1/customers', { external_ref: 'x' }],
      [read, 'POST', '/v1/withdrawals', payout],
      [write, 'POST', '/v1/withdrawals', payout],
      [write, 'POST', '/v1/withdrawals/pause', { reason: 'x' }],
      [write, 'GET', '/v1/customers', undefined],
    ];
    for (const [k, method, url, body] of cases) {
      expect(
        await call(method, url, { key: k, ...(body !== undefined && { body }) }),
      ).toMatchObject({
        status: 403,
        body: { error: { code: 'forbidden' } },
      });
    }
    expect((await call('GET', '/v1/customers', { key: read })).status).toBe(200);
  });

  it('never logs keys', async () => {
    await call('GET', '/v1/customers');
    expect(logs.join('')).not.toContain(key);
  });
});

describe('idempotency', () => {
  it('is required for every mutation', async () => {
    const id = randomUUID();
    const mutations: ['POST' | 'PATCH', string, unknown][] = [
      ['POST', '/v1/customers', { external_ref: 'x' }],
      ['PATCH', `/v1/customers/${id}`, { status: 'disabled' }],
      [
        'POST',
        '/v1/transfers',
        { from_customer_id: id, to_customer_id: randomUUID(), asset: 'USDC', amount: '1' },
      ],
      [
        'POST',
        '/v1/withdrawals',
        { customer_id: id, asset: 'USDC', amount: '1', destination: accountAddress() },
      ],
      ['POST', '/v1/withdrawals/pause', { reason: 'x' }],
      ['POST', '/v1/withdrawals/resume', { since: '2026-11-29T00:00:00Z' }],
      ['POST', '/v1/suspense/1/assign', { customer_id: id }],
      ['POST', '/v1/reconciliation/run', undefined],
      ['POST', '/v1/webhooks/deliveries/evt_1/redeliver', undefined],
      ['POST', '/v1/accounts', { external_ref: 'x' }],
      ['POST', `/v1/accounts/${id}/set-up-links`, {}],
      ['POST', `/v1/accounts/${id}/device-links`, {}],
      [
        'POST',
        `/v1/accounts/${id}/payments`,
        { asset: 'USDC', amount: '1', destination: accountAddress() },
      ],
      ['POST', `/v1/payments/${id}/cancel`, undefined],
      [
        'POST',
        `/v1/accounts/${id}/allowances`,
        {
          asset: 'USDC',
          amount: '1',
          period_seconds: 3_600,
          destination: accountAddress(),
          spender: accountAddress(),
        },
      ],
      ['POST', `/v1/allowances/${id}/end-links`, {}],
      ['PATCH', '/v1/fee-account', { paid_by: 'customer' }],
    ];
    for (const [method, url, body] of mutations) {
      for (const idem of [null, '', 'x'.repeat(256)]) {
        const r = await call(method, url, { idem, ...(body !== undefined && { body }) });
        expect(r, `${method} ${url}`).toMatchObject({
          status: 400,
          body: { error: { code: 'idempotency_key_required' } },
        });
      }
    }
    // And there are no other mutations.
    const spec = (await call('GET', '/openapi.json')).body;
    const declared = Object.entries(spec.paths).flatMap(([path, ops]) =>
      Object.keys(ops as object)
        .filter((m) => m !== 'get')
        .map((m) => `${m.toUpperCase()} ${path}`),
    );
    expect(declared).toHaveLength(mutations.length);
  });

  it('replays the first response', async () => {
    const request = { body: { external_ref: 'user_1' }, idem: 'k1' };
    const first = await call('POST', '/v1/customers', request);
    const again = await call('POST', '/v1/customers', request);
    expect(first.status).toBe(201);
    expect(again).toMatchObject({ status: 201, body: first.body });
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(
      await call('POST', '/v1/customers', { body: { external_ref: 'user_2' }, idem: 'k1' }),
    ).toMatchObject({ status: 422, body: { error: { code: 'idempotency_key_reused' } } });
  });

  it('makes a payout request safe to repeat', async () => {
    const c = await newCustomer();
    await fund(c.customer_id, 100n);
    const request = {
      idem: 'payout-1',
      body: {
        customer_id: c.customer_id,
        asset: 'USDC',
        amount: '60',
        destination: accountAddress(),
      },
    };
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => call('POST', '/v1/withdrawals', request)),
    );
    expect(new Set(responses.map((r) => r.body.withdrawal_id)).size).toBe(1);
    const balances = (await call('GET', `/v1/customers/${c.customer_id}/balances`)).body;
    expect(balances.data[0]).toMatchObject({ balance: '100', held: '60', available: '40' });
  });
});

describe('customers', () => {
  it('are created with a W address', async () => {
    const c = await newCustomer('user_8841');
    expect(c).toMatchObject({
      external_ref: 'user_8841',
      muxed_id: expect.stringMatching(/^1\d{9}$/),
      address_w: encodeMuxedContract(books.tenant.account, BigInt(c.muxed_id)),
      status: 'active',
    });
    expect((await call('GET', `/v1/customers/${c.customer_id}`)).body).toEqual(c);
    const dup = await call('POST', '/v1/customers', { body: { external_ref: 'user_8841' } });
    expect(dup).toMatchObject({
      status: 409,
      body: { error: { code: 'customer_exists', details: { customer_id: c.customer_id } } },
    });
  });

  it('page without gaps or repeats, and can be searched', async () => {
    const customers = [];
    for (let i = 0; i < 7; i++) customers.push(await newCustomer(`u%_${i}`));
    const seen: string[] = [];
    let cursor = '';
    do {
      const { body } = await call('GET', `/v1/customers?limit=3${cursor && `&cursor=${cursor}`}`);
      seen.push(...body.data.map((c: { external_ref: string }) => c.external_ref));
      cursor = body.next_cursor ?? '';
    } while (cursor);
    expect(seen).toEqual(['u%_6', 'u%_5', 'u%_4', 'u%_3', 'u%_2', 'u%_1', 'u%_0']);

    const search = async (q: string) =>
      (await call('GET', `/v1/customers?search=${encodeURIComponent(q)}`)).body.data.length;
    expect(await search('%_3')).toBe(1);
    expect(await search('%%')).toBe(0); // a literal, not a wildcard
    for (const key of ['address_w', 'muxed_id', 'customer_id'] as const) {
      expect(await search(customers[1]![key]), key).toBe(1);
    }
    expect((await call('GET', '/v1/customers?external_ref=u%25_1')).body.data).toHaveLength(1);
  });

  it('can be matched exactly, by anything that identifies them', async () => {
    const c = await newCustomer('user_88');
    const longer = await newCustomer('user_881');
    const numeric = await newCustomer(c.muxed_id); // a reference that is another one's ID
    const match = async (q: string) =>
      (await call('GET', `/v1/customers?match=${encodeURIComponent(q)}`)).body.data.map(
        (m: { customer_id: string }) => m.customer_id,
      );
    expect(await match('user_88')).toEqual([c.customer_id]);
    expect(await match('user_881')).toEqual([longer.customer_id]);
    expect(await match('user_8')).toEqual([]);
    expect(await match('USER_88')).toEqual([]);
    expect(await match(' user_88')).toEqual([]);
    expect(await match('%')).toEqual([]);
    expect(await match(c.address_w)).toEqual([c.customer_id]);
    expect(await match(c.customer_id)).toEqual([c.customer_id]);
    expect(await match(c.muxed_id)).toEqual([numeric.customer_id, c.customer_id]);
    // The same ID in another pool is somebody else's.
    expect(await match(encodeMuxedContract(contractId(), BigInt(c.muxed_id)))).toEqual([]);
    for (const empty of ['match=', 'search=', 'external_ref=']) {
      expect((await call('GET', `/v1/customers?${empty}`)).status, empty).toBe(400);
    }
  });

  it('can be disabled, which diverts deposits to suspense', async () => {
    const c = await newCustomer();
    const r = await call('PATCH', `/v1/customers/${c.customer_id}`, {
      body: { status: 'disabled' },
    });
    expect(r).toMatchObject({ status: 200, body: { status: 'disabled' } });
    await fund(c.customer_id, 5n);
    const { data } = (await call('GET', '/v1/suspense')).body;
    expect(data).toMatchObject([{ amount: '5', reason: 'customer_disabled' }]);
  });

  it('show their ledger history', async () => {
    const [a, b] = [await newCustomer(), await newCustomer()];
    await fund(a.customer_id, 100n);
    const { body: t } = await call('POST', '/v1/transfers', {
      body: {
        from_customer_id: a.customer_id,
        to_customer_id: b.customer_id,
        asset: 'USDC',
        amount: '30',
      },
    });
    const { body } = await call('GET', `/v1/customers/${a.customer_id}/entries`);
    expect(body.data).toMatchObject([
      {
        amount: '-30',
        balance_after: '70',
        reason: 'transfer',
        ref_id: t.transfer_id,
        ledger: null,
      },
      { amount: '100', balance_after: '100', reason: 'deposit', ledger: books.ledger },
    ]);
    const first = (await call('GET', `/v1/customers/${a.customer_id}/entries?limit=1`)).body;
    const second = (
      await call(
        'GET',
        `/v1/customers/${a.customer_id}/entries?limit=1&cursor=${first.next_cursor}`,
      )
    ).body;
    expect(second.data[0].amount).toBe('100');
  });
});

describe('amounts', () => {
  it.each([
    ['a JSON number', 100],
    ['a number beyond 2^53', 2 ** 53 + 2],
    ['a decimal', '1.5'],
    ['a negative', '-1'],
    ['an exponent', '1e6'],
    ['a leading zero', '01'],
    ['zero', '0'],
    ['more than i128', '170141183460469231731687303715884105728'],
    ['null', null],
    ['an array', ['1']],
  ])('refuse %s', async (_, amount) => {
    const [a, b] = [await newCustomer(), await newCustomer()];
    await fund(a.customer_id, 1_000n);
    const r = await call('POST', '/v1/transfers', {
      body: {
        from_customer_id: a.customer_id,
        to_customer_id: b.customer_id,
        asset: 'USDC',
        amount,
      },
    });
    expect(r.status).toBe(400);
    expect(['invalid_request', 'invalid_amount']).toContain(r.body.error.code);
  });

  it('keep every digit', async () => {
    const [a, b] = [await newCustomer(), await newCustomer()];
    const huge = 170141183460469231731687303715884105726n;
    await fund(a.customer_id, huge);
    const r = await call('POST', '/v1/transfers', {
      body: {
        from_customer_id: a.customer_id,
        to_customer_id: b.customer_id,
        asset: 'USDC',
        amount: huge.toString(),
      },
    });
    expect(r).toMatchObject({ status: 201, body: { amount: huge.toString() } });
    const { body } = await call('GET', `/v1/customers/${b.customer_id}/balances`);
    expect(body.data[0].balance).toBe(huge.toString());
  });
});

describe('withdrawals', () => {
  it('go from request to confirmation', async () => {
    const c = await newCustomer();
    await fund(c.customer_id, 100n);
    const destination = accountAddress();
    const { status, body } = await call('POST', '/v1/withdrawals', {
      body: { customer_id: c.customer_id, asset: 'USDC', amount: '40', fee: '1', destination },
    });
    expect(status).toBe(202);
    expect(body).toMatchObject({
      status: 'pending',
      amount: '40',
      fee: '1',
      destination,
      tx_hash: null,
      error: null,
    });

    const withdrawal = await books.reload({ id: body.withdrawal_id } as never);
    const { nonce } = await books.attempt(withdrawal);
    const event = books.payoutEvent(withdrawal, nonce);
    await books.ingest([event]);
    expect((await call('GET', `/v1/withdrawals/${body.withdrawal_id}`)).body).toMatchObject({
      status: 'confirmed',
      tx_hash: event.txHash,
      ledger: event.ledger,
    });
    const list = (await call('GET', '/v1/withdrawals?status=confirmed')).body;
    expect(list.data).toHaveLength(1);
    expect((await call('GET', '/v1/withdrawals?status=pending')).body.data).toEqual([]);
  });

  it('report why they are refused', async () => {
    const c = await newCustomer();
    const other = await newCustomer();
    await fund(c.customer_id, 10n);
    const request = (change: object) =>
      call('POST', '/v1/withdrawals', {
        body: {
          customer_id: c.customer_id,
          asset: 'USDC',
          amount: '10',
          destination: accountAddress(),
          ...change,
        },
      });
    expect(await request({ amount: '11' })).toMatchObject({
      status: 409,
      body: { error: { code: 'insufficient_funds', details: { available: '10' } } },
    });
    expect(await request({ destination: other.address_w })).toMatchObject({
      status: 409,
      body: { error: { code: 'use_internal_transfer' } },
    });
    expect(await request({ destination: 'nope' })).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_destination' } },
    });
    expect(await request({ asset: 'DOGE' })).toMatchObject({
      status: 404,
      body: { error: { code: 'asset_not_found' } },
    });
    expect(await request({ customer_id: randomUUID() })).toMatchObject({
      status: 404,
      body: { error: { code: 'customer_not_found' } },
    });
  });

  it('can be paused and resumed', async () => {
    const c = await newCustomer();
    await fund(c.customer_id, 10n);
    const paused = await call('POST', '/v1/withdrawals/pause', { body: { reason: 'drill' } });
    expect(paused.body).toMatchObject({ paused: true, reason: 'drill' });
    const body = {
      customer_id: c.customer_id,
      asset: 'USDC',
      amount: '1',
      destination: accountAddress(),
    };
    expect(await call('POST', '/v1/withdrawals', { body })).toMatchObject({
      status: 409,
      body: { error: { code: 'withdrawals_paused', details: { reason: 'drill' } } },
    });
    expect((await call('GET', '/v1/status')).body.withdrawals).toEqual(paused.body);
    // Whoever starts them again has seen why they were stopped, and all of it.
    for (const bad of [undefined, {}, { since: 'yesterday' }, { since: 5 }]) {
      expect(await call('POST', '/v1/withdrawals/resume', { body: bad })).toMatchObject({
        status: 400,
        body: { error: { code: 'invalid_request' } },
      });
    }
    const again = await call('POST', '/v1/withdrawals/pause', { body: { reason: 'INC-2' } });
    expect(again.body.reason).toBe('drill; INC-2');
    const resume = (since: string) => call('POST', '/v1/withdrawals/resume', { body: { since } });
    expect(await resume(paused.body.since)).toMatchObject({
      status: 409,
      body: {
        error: {
          code: 'withdrawals_paused',
          details: { reason: 'drill; INC-2', since: again.body.since },
        },
      },
    });
    const resumed = await resume(again.body.since);
    expect(resumed.body).toEqual({ paused: false, reason: null, since: null });
    expect((await call('POST', '/v1/withdrawals', { body })).status).toBe(202);
    const { rows } = await db.query(
      `SELECT action, actor FROM audit_log WHERE tenant_id = $1 AND action LIKE 'withdrawals.%' ORDER BY id`,
      [books.tenant.id],
    );
    expect(rows.map((r) => r.action)).toEqual([
      'withdrawals.paused',
      'withdrawals.paused',
      'withdrawals.resumed',
    ]);
    expect(rows[0]!.actor).toMatch(/^api_key:/);
  });
});

describe('suspense', () => {
  it('lists and assigns', async () => {
    const c = await newCustomer();
    await books.ingest([books.event({ amount: 25n, toMuxedId: 777n })]);
    const { data } = (await call('GET', '/v1/suspense')).body;
    expect(data).toMatchObject([{ amount: '25', reason: 'unknown_id', muxed_id: '777' }]);
    const url = `/v1/suspense/${data[0].suspense_id}/assign`;
    const body = { customer_id: c.customer_id };
    expect(await call('POST', url, { body })).toMatchObject({
      status: 200,
      body: { customer_id: c.customer_id },
    });
    expect(await call('POST', url, { body })).toMatchObject({
      status: 409,
      body: { error: { code: 'already_assigned' } },
    });
    expect((await call('GET', '/v1/suspense')).body.data).toEqual([]);
    expect((await call('GET', '/v1/suspense?status=assigned')).body.data).toHaveLength(1);
    for (const id of ['999999', 'abc', '-1']) {
      expect((await call('POST', `/v1/suspense/${id}/assign`, { body })).status).toBe(404);
    }
  });
});

describe('operations', () => {
  it('report reconciliation', async () => {
    expect((await call('GET', '/v1/reconciliation')).body).toMatchObject({
      status: 'unknown',
      data: [],
    });
    const c = await newCustomer();
    await fund(c.customer_id, 100n);
    const run = (onChain: bigint) =>
      recordReconciliation(db, books.asset, { onChain, ledgerSeq: books.ledger });
    await run(100n);
    expect((await call('GET', '/v1/reconciliation')).body).toMatchObject({
      status: 'ok',
      withdrawals: { paused: false },
      data: [
        {
          asset: 'USDC',
          asset_contract: books.asset.contract,
          on_chain: '100',
          ledger_total: '100',
          difference: '0',
        },
      ],
    });

    // An asset that nobody has looked at, or a look from long ago, is not "ok".
    const status = async (server = app) => {
      const headers = { authorization: `Bearer ${key}` };
      const r = await server.inject({ method: 'GET', url: '/v1/reconciliation', headers });
      return r.json().status;
    };
    const impatient = await buildServer({
      db: apiDb,
      networkPassphrase: PASSPHRASE,
      logger: pino({ level: 'silent' }),
      reconcileStaleMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await status(impatient)).toBe('stale');
    await impatient.close();
    const other = await db.tx((tx) =>
      createAsset(tx, {
        tenantId: books.tenant.id,
        contract: contractId(),
        code: 'EURC',
        issuer: accountAddress(),
        decimals: 7,
        openingBalance: 0n,
        openingLedger: books.ledger,
      }),
    );
    expect(await status()).toBe('unknown');
    await recordReconciliation(db, other, { onChain: 0n, ledgerSeq: books.ledger });
    expect(await status()).toBe('ok');
    await run(90n);
    expect((await call('GET', '/v1/reconciliation')).body).toMatchObject({
      status: 'mismatch',
      withdrawals: { paused: true },
      data: [
        { asset: 'EURC', difference: '0' },
        { asset: 'USDC', difference: '-10' },
      ],
    });
    const history = await call('GET', '/v1/reconciliation/history?only=mismatch');
    expect(history.body.data).toHaveLength(1);
  });

  it('report what was sent in tokens that are not listed', async () => {
    const c = await newCustomer();
    const event = books.event({
      amount: 12n,
      token: contractId(),
      toMuxedId: BigInt(c.muxed_id),
      asset: 'USDT:G',
    });
    await db.tx((tx) =>
      recordIgnored(tx, books.tenant.id, [event, books.event({ amount: 1n, token: contractId() })]),
    );
    const list = async (query = '') => (await call('GET', `/v1/ignored-events${query}`)).body.data;
    expect(await list()).toHaveLength(2);
    expect(await list('?limit=1')).toHaveLength(1);
    expect(await list(`?tx_hash=${event.txHash}`)).toEqual([
      {
        event_id: event.id,
        token: event.token,
        claimed_asset: 'USDT:G',
        amount: '12',
        from: event.from,
        muxed_id: c.muxed_id,
        tx_hash: event.txHash,
        ledger: event.ledger,
        closed_at: event.closedAt.toISOString(),
      },
    ]);
    expect((await call('GET', '/v1/unlisted-tokens')).body.data).toHaveLength(2);
  });

  it('refuse what is no time, or goes too deep', async () => {
    await db.tx((tx) => pauseWithdrawals(tx, books.tenant.id, 'x', 'cli:ops'));
    for (const since of ['9999-12-31T23:59:60Z', '2026-12-31T23:59:60Z', '2026-02-30T00:00:00Z']) {
      const { status } = await call('POST', '/v1/withdrawals/resume', { body: { since } });
      expect(status, since).toBeLessThan(500);
      expect(status, since).toBeGreaterThanOrEqual(400);
    }
    const deep = (n: number) => `{"external_ref":${'{"a":'.repeat(n)}1${'}'.repeat(n)}}`;
    for (const payload of [deep(9_000), `${'['.repeat(30_000)}${']'.repeat(30_000)}`]) {
      const { statusCode } = await app.inject({
        method: 'POST',
        url: '/v1/customers',
        headers: {
          authorization: `Bearer ${key}`,
          'idempotency-key': `${Math.random()}`,
          'content-type': 'application/json',
        },
        payload,
      });
      expect(statusCode).toBe(400);
    }
    // However deep it is, what cannot be stored is refused.
    const body = { external_ref: { a: [{ b: 'x\0' }] } };
    expect((await call('POST', '/v1/customers', { body })).status).toBe(400);
  });

  it('do not resume while the books are wrong', async () => {
    const c = await newCustomer();
    await fund(c.customer_id, 100n);
    const check = (onChain: bigint) =>
      recordReconciliation(db, books.asset, { onChain, ledgerSeq: ++books.ledger });
    const resume = async () => {
      const { since } = (await call('GET', '/v1/status')).body.withdrawals;
      return call('POST', '/v1/withdrawals/resume', { body: { since } });
    };
    await check(90n);
    expect(await resume()).toMatchObject({
      status: 409,
      body: { error: { code: 'books_mismatch', details: { assets: ['USDC'] } } },
    });
    // Nor while more is promised to customers than there is.
    const theft = books.event({
      from: books.tenant.account,
      to: accountAddress(),
      amount: 10n,
      spentNonces: [],
    });
    await books.ingest([theft]);
    await check(90n);
    expect(await resume()).toMatchObject({
      status: 409,
      body: {
        error: { code: 'books_short', details: { short: [{ asset: 'USDC', amount: '10' }] } },
      },
    });
    await books.ingest([books.event({ amount: 10n })]);
    // (What was sent to nobody belongs to somebody.)
    expect((await resume()).body.error.code).toBe('books_short');
    await db.tx((tx) =>
      adjust(tx, books.tenant.id, {
        asset: 'USDC',
        from: c.customer_id,
        to: 'suspense',
        amount: 10n,
        reason: 'INC-3',
        actor: 'cli:ops',
        for: theft.id,
      }),
    );
    await check(100n);
    expect((await resume()).status).toBe(200);
  });

  it('report status, assets and deliveries', async () => {
    const c = await newCustomer();
    await fund(c.customer_id, 100n);
    await setWebhook(db, new SecretBox('00'.repeat(32)), books.tenant.id, {
      url: 'https://x.test/',
    });
    expect((await call('GET', '/v1/status')).body).toMatchObject({
      tenant: { tenant_id: books.tenant.id, account: books.tenant.account },
      network_passphrase: PASSPHRASE,
      ingestion: { ledger: books.ledger, lag: 0, error: null },
      open: { withdrawals: 0, suspense: 0, webhooks: 1, failed_webhooks: 0 },
    });
    expect((await call('GET', '/v1/assets')).body.data).toMatchObject([
      { asset: 'USDC', enabled: true, totals: { customers: '100', suspense: '0', pool: '100' } },
    ]);
    const deliveries = (await call('GET', '/v1/webhooks/deliveries')).body.data;
    expect(deliveries).toMatchObject([
      { type: 'deposit.credited', status: 'pending', attempts: 0 },
    ]);
    const url = `/v1/webhooks/deliveries/${deliveries[0].event_id}/redeliver`;
    expect((await call('POST', url)).status).toBe(202);
    expect((await call('POST', '/v1/webhooks/deliveries/evt_x/redeliver')).status).toBe(404);
    expect((await call('GET', '/v1/unlisted-tokens')).body).toEqual({ data: [] });
  });

  it('serve health checks and the API description without a key', async () => {
    for (const url of ['/healthz', '/readyz', '/openapi.json']) {
      expect((await call('GET', url, { key: null })).status).toBe(200);
    }
    const spec = (await call('GET', '/openapi.json')).body;
    expect(spec.openapi).toBe('3.1.0');
    // Everything the plan lists is there.
    for (const path of [
      '/v1/customers',
      '/v1/customers/{id}',
      '/v1/customers/{id}/balances',
      '/v1/customers/{id}/entries',
      '/v1/transfers',
      '/v1/withdrawals',
      '/v1/withdrawals/{id}',
      '/v1/suspense',
      '/v1/suspense/{id}/assign',
      '/v1/reconciliation',
    ]) {
      expect(spec.paths).toHaveProperty([path]);
    }
  });
});

describe('tenants', () => {
  it('cannot see or touch each other', async () => {
    const mine = await newCustomer();
    await fund(mine.customer_id, 100n);
    await books.ingest([books.event({ amount: 5n })]);
    const suspenseId = (await call('GET', '/v1/suspense')).body.data[0].suspense_id;
    const { body: w } = await call('POST', '/v1/withdrawals', {
      body: {
        customer_id: mine.customer_id,
        asset: 'USDC',
        amount: '1',
        destination: accountAddress(),
      },
    });

    const other = await Books.create(db);
    const theirKey = await newKey(other, ['read', 'write', 'withdraw']);
    const theirs = (
      await call('POST', '/v1/customers', { key: theirKey, body: { external_ref: 'x' } })
    ).body;

    for (const url of [
      `/v1/customers/${mine.customer_id}`,
      `/v1/customers/${mine.customer_id}/balances`,
      `/v1/customers/${mine.customer_id}/entries`,
      `/v1/withdrawals/${w.withdrawal_id}`,
    ]) {
      expect((await call('GET', url, { key: theirKey })).status, url).toBe(404);
    }
    for (const url of ['/v1/suspense', '/v1/withdrawals', '/v1/webhooks/deliveries']) {
      expect((await call('GET', url, { key: theirKey })).body.data, url).toEqual([]);
    }
    const attacks: [string, unknown][] = [
      [`/v1/suspense/${suspenseId}/assign`, { customer_id: theirs.customer_id }],
      [
        '/v1/withdrawals',
        {
          customer_id: mine.customer_id,
          asset: 'USDC',
          amount: '1',
          destination: accountAddress(),
        },
      ],
      [
        '/v1/withdrawals',
        {
          customer_id: theirs.customer_id,
          asset: books.asset.contract,
          amount: '1',
          destination: accountAddress(),
        },
      ],
      [
        '/v1/transfers',
        {
          from_customer_id: mine.customer_id,
          to_customer_id: theirs.customer_id,
          asset: 'USDC',
          amount: '1',
        },
      ],
    ];
    for (const [url, body] of attacks) {
      expect((await call('POST', url, { key: theirKey, body })).status, url).toBe(404);
    }
    expect(
      (await call('GET', `/v1/customers/${mine.customer_id}/balances`)).body.data[0],
    ).toMatchObject({ balance: '100', held: '1' });
  });
});

describe('robustness', () => {
  it.each([
    ['malformed JSON', { raw: '{' }, 400],
    ['an empty body', { raw: '' }, 400],
    ['a missing field', { body: {} }, 400],
    ['an unknown field', { body: { external_ref: 'x', muxed_id: '5' } }, 400],
    ['a wrong type', { body: { external_ref: 5 } }, 400],
    ['an overlong reference', { body: { external_ref: 'x'.repeat(256) } }, 400],
    ['a body that is too large', { body: { external_ref: 'x'.repeat(70_000) } }, 413],
  ])('answers %s cleanly', async (_, request, status) => {
    const r = await call('POST', '/v1/customers', request);
    expect(r.status).toBe(status);
    expect(r.body.error.code).toBe('invalid_request');
    expect(r.body.request_id).toMatch(/^req_/);
  });

  it.each([
    '/v1/customers?limit=0',
    '/v1/customers?limit=201',
    '/v1/customers?limit=abc',
    `/v1/customers?cursor=${encodeURIComponent("1'; DROP TABLE customers;--")}`,
    '/v1/withdrawals?cursor=abc',
    '/v1/withdrawals?status=nope',
    '/v1/withdrawals?customer_id=nope',
    '/v1/suspense?cursor=99999999999999999999999',
  ])('refuses %s', async (url) => {
    expect((await call('GET', url)).status).toBe(400);
  });

  it('answers unknown IDs and routes with 404', async () => {
    for (const url of [
      '/v1/nope',
      '/v1/customers/not-a-uuid',
      `/v1/customers/${randomUUID()}`,
      '/v1/withdrawals/not-a-uuid',
      `/v1/transfers/${randomUUID()}`,
    ]) {
      expect((await call('GET', url)).status, url).toBe(404);
    }
  });

  it('does not leak internals', async () => {
    const broken = await buildServer({
      db: {
        query: () => Promise.reject(new Error('password=hunter2 at 10.0.0.5')),
      } as unknown as Database,
      networkPassphrase: PASSPHRASE,
      logger: pino({ level: 'silent' }),
    });
    const r = await broken.inject({
      url: '/v1/customers',
      headers: { authorization: 'Bearer mxl_x' },
    });
    expect(r.statusCode).toBe(500);
    expect(r.body).not.toContain('hunter2');
    expect(r.json().error).toEqual({ code: 'internal', message: 'internal error' });
    expect((await broken.inject({ url: '/readyz' })).statusCode).toBe(503);
    await broken.close();
  });

  it('limits the request rate per key', async () => {
    const limited = await buildServer({
      db: apiDb,
      networkPassphrase: PASSPHRASE,
      logger: pino({ level: 'silent' }),
      rateLimitPerMinute: 3,
    });
    const get = (k: string) =>
      limited.inject({ url: '/v1/customers', headers: { authorization: `Bearer ${k}` } });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await get(key)).statusCode);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    const refused = await get(key);
    expect(refused.json().error.code).toBe('rate_limited');
    expect((await get(await newKey(books, ['read']))).statusCode).toBe(200);
    expect((await limited.inject({ url: '/healthz' })).statusCode).toBe(200);
    await limited.close();
  });
});

describe('limits', () => {
  const server = (options: Partial<Parameters<typeof buildServer>[0]> = {}) =>
    buildServer({
      db: apiDb,
      networkPassphrase: PASSPHRASE,
      logger: pino({ level: 'silent' }),
      rateLimitPerMinute: 4,
      ...options,
    });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('do not let anyone guess keys, however often they change them', async () => {
    const limited = await server();
    const get = async (token: string) => {
      const r = await limited.inject({ url: '/v1/customers', headers: bearer(token) });
      return r.statusCode;
    };
    const used = await newKey(books, ['read']);
    expect(await get(used)).toBe(200);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push(await get(`mxl_${randomUUID()}`));
    expect(codes).toEqual([401, 401, 401, 401, 429, 429]);
    // Whoever works from the same address can go on.
    expect(await get(used)).toBe(200);
    const refused = await limited.inject({ url: '/v1/customers' });
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    // Until their key is revoked.
    await db.query('UPDATE api_keys SET revoked_at = now() WHERE hash = $1', [sha256(used)]);
    expect(await get(used)).toBe(401);
    expect(await get(used)).toBe(429);
    await limited.close();
  });

  it('apply to what does not exist', async () => {
    const limited = await server();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await limited.inject({ url: `/nowhere/${i}` })).statusCode);
    }
    expect(codes).toEqual([404, 404, 404, 404, 429, 429]);
    await limited.close();
  });

  it.each([
    ['the one proxy in front', 1, '9.9.9.9'],
    ['the addresses of proxies', '127.0.0.1', '9.9.9.9'],
  ] as const)('believe %s, and nobody behind it', async (_, trustProxy, real) => {
    const limited = await server({ trustProxy });
    const from = async (forwarded: string) =>
      (
        await limited.inject({
          url: '/v1/customers',
          headers: { ...bearer('mxl_x'), 'x-forwarded-for': forwarded },
        })
      ).statusCode;
    const codes: number[] = [];
    // The payer adds what they like. The proxy adds where they came from.
    for (let i = 0; i < 6; i++) codes.push(await from(`10.0.0.${i}, ${real}`));
    expect(codes).toEqual([401, 401, 401, 401, 429, 429]);
    expect(await from('10.0.0.1, 8.8.8.8')).toBe(401);
    await limited.close();
  });

  it('believe nobody by default', async () => {
    const limited = await server();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const headers = { ...bearer('mxl_x'), 'x-forwarded-for': `10.0.0.${i}` };
      codes.push((await limited.inject({ url: '/v1/customers', headers })).statusCode);
    }
    expect(codes).toEqual([401, 401, 401, 401, 429, 429]);
    await limited.close();
  });
});

describe('keys', () => {
  it('can run out', async () => {
    const expired = await createApiKey(db, {
      tenantId: books.tenant.id,
      name: 'old',
      scopes: ['read'],
      expiresAt: new Date(Date.now() - 1_000),
    });
    const valid = await createApiKey(db, {
      tenantId: books.tenant.id,
      name: 'new',
      scopes: ['read'],
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await call('GET', '/v1/customers', { key: expired.key })).status).toBe(401);
    expect((await call('GET', '/v1/customers', { key: valid.key })).status).toBe(200);
  });
});

describe('text', () => {
  it.each([
    ['NUL', '"a\\u0000b"'],
    ['half a character', '"a\\ud800b"'],
    ['the other half', '"\\udc00"'],
  ])('with %s is refused as the mistake that it is', async (_, json) => {
    const raw = `{"external_ref":${json}}`;
    const r = await call('POST', '/v1/customers', { raw });
    expect(r).toMatchObject({ status: 400, body: { error: { code: 'invalid_request' } } });
    expect((await call('GET', '/v1/customers?search=a%00b')).status).toBe(400);
    expect((await call('GET', '/v1/customers/a%00b')).status).toBe(400);
    // A whole one is fine.
    const ok = await call('POST', '/v1/customers', { raw: '{"external_ref":"a\\ud83d\\ude00"}' });
    expect(ok).toMatchObject({ status: 201, body: { external_ref: 'a😀' } });
  });
});

describe('pausing', () => {
  it('takes effect every time, also with a key that was used before', async () => {
    const pause = () =>
      call('POST', '/v1/withdrawals/pause', { body: { reason: 'INC-1' }, idem: 'panic' });
    expect(await pause()).toMatchObject({ status: 200, body: { paused: true } });
    const since = (await books.tenantNow()).withdrawalsPausedAt!.toISOString();
    const calm = () => call('POST', '/v1/withdrawals/resume', { body: { since }, idem: 'calm' });
    await calm();
    expect((await books.tenantNow()).withdrawalsPausedAt).toBeNull();
    expect(await pause()).toMatchObject({ status: 200, body: { paused: true } });
    expect((await books.tenantNow()).withdrawalsPausedAt).not.toBeNull();
    // But an old request to resume, repeated by a network, does not.
    expect((await calm()).status).toBe(200);
    expect((await books.tenantNow()).withdrawalsPausedAt).not.toBeNull();
    // And it still wants a key, like everything that changes something.
    const r = await call('POST', '/v1/withdrawals/pause', { body: { reason: 'x' }, idem: null });
    expect(r).toMatchObject({ body: { error: { code: 'idempotency_key_required' } } });
  });
});

describe('the audit log', () => {
  it('says who changed what', async () => {
    const { id } = books.tenant;
    const actor = 'cli:ops';
    const { id: keyId } = await createApiKey(db, {
      tenantId: id,
      name: 'k',
      scopes: ['read'],
      actor,
    });
    await revokeApiKey(db, id, keyId, actor);
    await revokeApiKey(db, id, keyId, actor); // nothing changed
    await setAssetEnabled(db, id, books.asset.id, false, actor);
    await setAssetEnabled(db, id, books.asset.id, false, actor); // nothing changed
    await setAssetEnabled(db, id, books.asset.id, true, actor);
    await updateTenant(db, id, { pauseOnAlert: false }, actor);
    const box = new SecretBox('00'.repeat(32));
    await setWebhook(db, box, id, { url: 'https://x.test/', actor });
    await setWebhook(db, box, id, { actor });
    const { rows } = await db.query<{ action: string; detail: object }>(
      'SELECT action, detail FROM audit_log WHERE tenant_id = $1 AND actor = $2 ORDER BY id',
      [id, actor],
    );
    expect(rows.map((r) => r.action)).toEqual([
      'api_key.created',
      'api_key.revoked',
      'asset.disabled',
      'asset.enabled',
      'tenant.updated',
      'webhook.set',
      'webhook.secret_rotated',
    ]);
    expect(rows[4]!.detail).toEqual({ pauseOnAlert: false });
    expect(JSON.stringify(rows)).not.toContain('whsec_');
    // Adding an asset was recorded as well, when the fixture did it.
    const { rowCount } = await db.query(
      `SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action = 'asset.added'`,
      [id],
    );
    expect(rowCount).toBe(1);
  });
});

describe('public pay information', () => {
  it('is served for active customers only, and reveals nothing about them', async () => {
    const c = await newCustomer('secret_ref');
    const get = (address: string) => call('GET', `/v1/public/pay/${address}`, { key: null });
    const r = await get(c.address_w);
    expect(r).toMatchObject({
      status: 200,
      body: { name: 'Acme', address_w: c.address_w, assets: [{ asset: 'USDC' }] },
    });
    expect(JSON.stringify(r.body)).not.toContain('secret_ref');
    expect(JSON.stringify(r.body)).not.toContain(c.customer_id);

    await call('PATCH', `/v1/customers/${c.customer_id}`, { body: { status: 'disabled' } });
    for (const address of [
      c.address_w,
      encodeMuxedContract(books.tenant.account, 999n),
      encodeMuxedContract(contractId(), 1n),
      books.tenant.account,
      'nope',
    ]) {
      expect((await get(address)).status).toBe(404);
    }
  });

  it('is off by default', async () => {
    const closed = await buildServer({
      db: apiDb,
      networkPassphrase: PASSPHRASE,
      logger: pino({ level: 'silent' }),
    });
    const c = await newCustomer();
    expect((await closed.inject({ url: `/v1/public/pay/${c.address_w}` })).statusCode).toBe(404);
    await closed.close();
  });
});
