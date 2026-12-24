import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MuxLedger, MuxLedgerConnectionError, MuxLedgerError } from './client.js';
import { verifyWebhook, WebhookVerificationError } from './webhooks.js';

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

function client(...answers: Answer[]) {
  const requests: { url: string; init: RequestInit }[] = [];
  const mux = new MuxLedger({
    baseUrl: 'https://mux.test/',
    apiKey: 'mxl_key',
    maxRetries: 3,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init: init! });
      const answer = answers.shift() ?? { status: 500 };
      if (answer instanceof Error) throw answer;
      return Response.json(answer.body ?? {}, {
        status: answer.status ?? 200,
        ...(answer.headers && { headers: answer.headers }),
      });
    },
  });
  const header = (i: number, name: string) => new Headers(requests[i]!.init.headers).get(name);
  return { mux, requests, header };
}

describe('MuxLedger', () => {
  it('says what is missing', () => {
    const missing = undefined as unknown as string;
    expect(() => new MuxLedger({ baseUrl: missing, apiKey: 'mxl_key' })).toThrow(/baseUrl/);
    expect(() => new MuxLedger({ baseUrl: 'mux.test', apiKey: 'mxl_key' })).toThrow(/baseUrl/);
    expect(() => new MuxLedger({ baseUrl: 'https://mux.test', apiKey: missing })).toThrow(/apiKey/);
    expect(() => new MuxLedger({ baseUrl: 'https://mux.test', apiKey: '' })).toThrow(/apiKey/);
  });

  it('calls fetch as a function, its own and the one it is given', async () => {
    const strict = async function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Response.json({ data: [] });
    };
    const options = { baseUrl: 'https://mux.test', apiKey: 'mxl_key', maxRetries: 0 };
    expect(await new MuxLedger({ ...options, fetch: strict }).assets.list()).toEqual([]);
    vi.stubGlobal('fetch', strict);
    try {
      expect(await new MuxLedger(options).assets.list()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not follow redirects, and asks no runtime for what it may not have', async () => {
    const { mux, requests } = client({
      status: 308,
      headers: { location: 'https://elsewhere.test/v1/assets' },
    });
    await expect(mux.assets.list()).rejects.toMatchObject({
      status: 308,
      code: 'unexpected_redirect',
      message: expect.stringContaining('https://elsewhere.test'),
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.init.redirect).toBe('manual');
  });

  it('sends the key, an idempotency key and bigints as strings', async () => {
    const { mux, requests, header } = client({ status: 202, body: { withdrawal_id: 'w' } });
    await mux.withdrawals.create({
      customer_id: 'c',
      asset: 'USDC',
      amount: 9_007_199_254_740_993n,
      destination: 'G',
    });
    expect(requests[0]!.url).toBe('https://mux.test/v1/withdrawals');
    expect(header(0, 'authorization')).toBe('Bearer mxl_key');
    expect(header(0, 'idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(String(requests[0]!.init.body)).amount).toBe('9007199254740993');
  });

  it('retries with the same idempotency key', async () => {
    const { mux, requests, header } = client(
      new TypeError('fetch failed'),
      { status: 503 },
      { status: 429 },
      { status: 201, body: { customer_id: 'c' } },
    );
    expect(await mux.customers.create({ external_ref: 'x' })).toEqual({ customer_id: 'c' });
    expect(requests).toHaveLength(4);
    const keys = requests.map((_, i) => header(i, 'idempotency-key'));
    expect(new Set(keys).size).toBe(1);
    expect(new Set(requests.map((r) => r.init.body)).size).toBe(1);
  });

  it('uses the key it is given', async () => {
    const { mux, header } = client({ body: {} });
    const since = '2026-11-29T22:00:00.000Z';
    await mux.withdrawals.resume({ since }, { idempotencyKey: 'order-7' });
    expect(header(0, 'idempotency-key')).toBe('order-7');
  });

  it('does not retry a refusal', async () => {
    const { mux, requests } = client({
      status: 409,
      body: {
        error: { code: 'insufficient_funds', message: 'no', details: { available: '5' } },
        request_id: 'req_1',
      },
    });
    const error = await mux.transfers
      .create({ from_customer_id: 'a', to_customer_id: 'b', asset: 'X', amount: '1' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MuxLedgerError);
    expect(error).toMatchObject({
      status: 409,
      code: 'insufficient_funds',
      details: { available: '5' },
      requestId: 'req_1',
    });
    expect(requests).toHaveLength(1);
  });

  it('gives up after the configured tries', async () => {
    const down = Array.from({ length: 10 }, () => new TypeError('fetch failed'));
    const { mux, requests } = client(...down);
    await expect(mux.status()).rejects.toThrow(MuxLedgerConnectionError);
    expect(requests).toHaveLength(4);
  }, 20_000);

  it('escapes IDs in paths', async () => {
    const { mux, requests } = client({ body: {} });
    await mux.customers.get('../withdrawals?x=/');
    expect(requests[0]!.url).toBe('https://mux.test/v1/customers/..%2Fwithdrawals%3Fx%3D%2F');
  });

  it('iterates over pages', async () => {
    const { mux, requests } = client(
      { body: { data: [1, 2], next_cursor: 'c1' } },
      { body: { data: [3], next_cursor: null } },
    );
    const seen: unknown[] = [];
    for await (const item of mux.all(mux.customers.list, { limit: 2 })) seen.push(item);
    expect(seen).toEqual([1, 2, 3]);
    expect(requests.map((r) => r.url)).toEqual([
      'https://mux.test/v1/customers?limit=2',
      'https://mux.test/v1/customers?limit=2&cursor=c1',
    ]);
  });

  it('waits for a payout to finish', async () => {
    const { mux } = client(
      { body: { status: 'pending' } },
      { body: { status: 'submitted' } },
      { body: { status: 'confirmed', tx_hash: 'ab' } },
    );
    expect(await mux.withdrawals.waitFor('w', { pollMs: 1 })).toMatchObject({ tx_hash: 'ab' });
  });
});

describe('verifyWebhook', () => {
  const raw = randomBytes(32);
  const secret = `whsec_${raw.toString('base64url')}`;
  const body = '{"id":"evt_1","type":"deposit.credited","data":{"amount":"1"}}';
  const now = 1_795_900_000;
  const sign = (key = raw, t = now, text = body) =>
    `t=${t},v1=${createHmac('sha256', key).update(`${t}.${text}`).digest('hex')}`;

  it('accepts an authentic delivery', async () => {
    const event = await verifyWebhook({ body, signature: sign(), secret, now });
    expect(event).toMatchObject({ id: 'evt_1', type: 'deposit.credited' });
  });

  it('accepts either signature while a secret is rotated', async () => {
    const signature = `${sign(randomBytes(32))},${sign().split(',')[1]}`;
    expect(await verifyWebhook({ body, signature, secret, now })).toMatchObject({ id: 'evt_1' });
  });

  it.each([
    ['another body', { body: body.replace('"1"', '"9"') }],
    ['another secret', { signature: sign(randomBytes(32)) }],
    ['an old delivery', { now: now + 301 }],
    ['a delivery from the future', { now: now - 301 }],
    ['no header', { signature: undefined }],
    ['a header without signature', { signature: `t=${now}` }],
    ['a short signature', { signature: `t=${now},v1=00` }],
    ['garbage', { signature: 'hello' }],
    ['a secret of the wrong kind', { secret: 'mxl_abc' }],
  ])('refuses %s', async (_, change) => {
    await expect(
      verifyWebhook({ body, signature: sign(), secret, now, ...change }),
    ).rejects.toThrow(WebhookVerificationError);
  });
});

describe('accounts that customers hold', () => {
  it('asks for an account, with a key that makes asking again safe', async () => {
    const created = {
      account: { account_id: 'a1', status: 'waiting_for_customer' },
      set_up: { url: 'https://sign.test/s/abc' },
    };
    const { mux, requests, header } = client({ status: 503 }, { status: 201, body: created });
    expect(
      await mux.accounts.create({ external_ref: 'ada', return_url: 'https://shop.test/welcome' }),
    ).toEqual(created);
    expect(requests.map((r) => [r.init.method, r.url])).toEqual([
      ['POST', 'https://mux.test/v1/accounts'],
      ['POST', 'https://mux.test/v1/accounts'],
    ]);
    // One key for both tries.
    expect(header(0, 'idempotency-key')).toBe(header(1, 'idempotency-key'));
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      external_ref: 'ada',
      return_url: 'https://shop.test/welcome',
    });
  });

  it('reads accounts, what they hold and what arrived', async () => {
    const { mux, requests } = client(
      { body: { data: [{ account_id: 'a1' }], next_cursor: null } },
      { body: { data: [{ asset: 'native', balance: '5' }] } },
      { body: { data: [], next_cursor: null } },
      { body: { account_id: 'a/1' } },
    );
    await mux.accounts.list({ kind: 'passkey', limit: 5 });
    expect(await mux.accounts.balances('a1')).toEqual([{ asset: 'native', balance: '5' }]);
    await mux.accounts.deposits('a1', { cursor: 'c' });
    await mux.accounts.get('a/1');
    expect(requests.map((r) => r.url)).toEqual([
      'https://mux.test/v1/accounts?kind=passkey&limit=5',
      'https://mux.test/v1/accounts/a1/balances',
      'https://mux.test/v1/accounts/a1/deposits?cursor=c',
      'https://mux.test/v1/accounts/a%2F1',
    ]);
  });

  it('asks for links, payments, and who pays the fees', async () => {
    const { mux, requests } = client(
      { status: 201, body: { kind: 'set_up' } },
      { status: 201, body: { kind: 'add_device' } },
      { status: 201, body: { payment_id: 'p1', status: 'waiting' } },
      { body: { payment_id: 'p1', status: 'cancelled' } },
      { body: { paid_by: 'customer' } },
    );
    await mux.accounts.setUpLink('a1', { expires_in: 3_600 });
    await mux.accounts.deviceLink('a1');
    await mux.payments.create('a1', { asset: 'USDC', amount: 25n, destination: 'G...' });
    await mux.payments.cancel('p1');
    expect(await mux.feeAccount.setPaidBy('customer')).toEqual({ paid_by: 'customer' });
    expect(requests.map((r) => [r.init.method, r.url, r.init.body ?? null])).toEqual([
      ['POST', 'https://mux.test/v1/accounts/a1/set-up-links', '{"expires_in":3600}'],
      ['POST', 'https://mux.test/v1/accounts/a1/device-links', '{}'],
      [
        'POST',
        'https://mux.test/v1/accounts/a1/payments',
        '{"asset":"USDC","amount":"25","destination":"G..."}',
      ],
      ['POST', 'https://mux.test/v1/payments/p1/cancel', null],
      ['PATCH', 'https://mux.test/v1/fee-account', '{"paid_by":"customer"}'],
    ]);
  });

  it('asks for allowances, reads them, and asks for links to end them', async () => {
    const { mux, requests, header } = client(
      { status: 201, body: { allowance_id: 'al1', status: 'waiting', url: 'https://s/x' } },
      { body: { allowance_id: 'al1', status: 'active', rule_id: 3 } },
      { body: { data: [], next_cursor: null } },
      { status: 201, body: { kind: 'end_allowance', allowance_id: 'al1', url: 'https://s/y' } },
    );
    const asked = await mux.allowances.create(
      'a1',
      {
        asset: 'native',
        amount: 50_000_000n,
        per_period: '50000000',
        period_seconds: 2_592_000,
        destination: 'W...',
        spender: 'G...',
        valid_until: '2027-01-24T00:00:00Z',
        return_url: 'https://shop.test/back',
      },
      { idempotencyKey: 'sub-42' },
    );
    expect(asked.url).toBe('https://s/x');
    expect(header(0, 'idempotency-key')).toBe('sub-42');
    expect((await mux.allowances.get('al1')).rule_id).toBe(3);
    await mux.allowances.list('a/1', { limit: 10 });
    expect((await mux.allowances.endLink('al1', { return_url: 'https://shop.test/x' })).url).toBe(
      'https://s/y',
    );
    expect(requests.map((r) => [r.init.method, r.url, r.init.body ?? null])).toEqual([
      [
        'POST',
        'https://mux.test/v1/accounts/a1/allowances',
        '{"asset":"native","amount":"50000000","per_period":"50000000","period_seconds":2592000,' +
          '"destination":"W...","spender":"G...","valid_until":"2027-01-24T00:00:00Z",' +
          '"return_url":"https://shop.test/back"}',
      ],
      ['GET', 'https://mux.test/v1/allowances/al1', null],
      ['GET', 'https://mux.test/v1/accounts/a%2F1/allowances?limit=10', null],
      [
        'POST',
        'https://mux.test/v1/allowances/al1/end-links',
        '{"return_url":"https://shop.test/x"}',
      ],
    ]);
  });

  it('waits for a payment until it is done with, whichever way', async () => {
    const { mux } = client(
      { body: { payment_id: 'p1', status: 'waiting' } },
      { body: { payment_id: 'p1', status: 'submitted' } },
      { body: { payment_id: 'p1', status: 'declined' } },
    );
    expect(await mux.payments.waitFor('p1', { pollMs: 1 })).toMatchObject({ status: 'declined' });
  });
});
