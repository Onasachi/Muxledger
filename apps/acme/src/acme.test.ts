import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebhookEvent } from '@muxledger/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Acme, type Overview } from './acme.js';
import { Limiter, makeSession, readSession } from './auth.js';
import { type Config, loadConfig } from './config.js';
import { Journal } from './journal.js';
import { connect } from './muxledger.js';
import { serve } from './server.js';
import { Store } from './store.js';
import { FakeMuxLedger } from './testing/fake-muxledger.js';

const XLM = 10_000_000n;
const SECRET = 's'.repeat(40);
const DESTINATION = `G${'A'.repeat(55)}`;

let fake: FakeMuxLedger;
let directory: string;
let config: Config;
let acme: Acme;
let server: Server;
let base: string;

async function startAcme(): Promise<void> {
  const journal = new Journal();
  acme = new Acme(connect(config, journal), new Store(config.file), journal, config);
  server = serve(acme, fileURLToPath(new URL('../public', import.meta.url)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function stopAcme(): void {
  server.closeAllConnections();
  server.close();
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fake = await new FakeMuxLedger().start();
  directory = mkdtempSync(join(tmpdir(), 'acme-'));
  config = loadConfig({
    MUXLEDGER_URL: fake.url,
    MUXLEDGER_API_KEY: fake.apiKey,
    MUXLEDGER_WEBHOOK_SECRET: fake.secret,
    ACME_SECRET: SECRET,
    ACME_FILE: join(directory, 'acme.json'),
    ACME_INVITE: 'please',
    ACME_FEE: '0.05',
    ACME_GIFT: 'XLM=5, USDC=1',
    ACME_EXPLORER_URL: 'https://explorer.test/tx/',
    ACME_PAY_URL: 'https://pay.test/pay/',
    ACME_INSECURE_COOKIE: 'true',
  });
  await startAcme();
});

afterEach(() => {
  stopAcme();
  fake.stop();
  rmSync(directory, { recursive: true });
  vi.restoreAllMocks();
});

type Answer = { status: number; body: Record<string, unknown>; cookie: string };

async function post(
  path: string,
  body: object,
  cookie = '',
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, cookie, ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    cookie: (response.headers.get('set-cookie') ?? '').split(';')[0]!,
  };
}

async function join_(name: string): Promise<{ cookie: string; ref: string; password: string }> {
  const password = `password of ${name}`;
  const { status, cookie } = await post('/api/signup', { name, password, invite: 'please' });
  expect(status).toBe(200);
  return { cookie, password, ref: `acme_${acme.store.byName(name)!.id}` };
}

async function me(cookie: string): Promise<Overview> {
  const response = await fetch(`${base}/api/me`, { headers: { cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as Overview;
}

const balance = async (cookie: string, asset = 'XLM') =>
  (await me(cookie)).balances.find((b) => b.asset === asset)!;

async function hook(event: WebhookEvent, signature?: string): Promise<number> {
  const body = JSON.stringify(event);
  const response = await fetch(`${base}/hooks/muxledger`, {
    method: 'POST',
    headers: { 'x-muxledger-signature': signature ?? fake.sign(body) },
    body,
  });
  return response.status;
}

const id = () => crypto.randomUUID();

describe('signing up', () => {
  it('makes a customer, and shows their address', async () => {
    const { cookie, ref } = await join_('ada');
    const mine = await me(cookie);
    expect(mine.name).toBe('ada');
    expect(mine.address).toBe(fake.byRef(ref).address);
    expect(mine.payUrl).toBe(`https://pay.test/pay/${mine.address}`);
    expect(mine.balances.map((b) => `${b.asset} ${b.available}`)).toEqual([
      'USDC 0.00',
      'XLM 0.00',
    ]);
  });

  it('wants the invitation, a name, and a password', async () => {
    const good = { name: 'ada', password: 'long enough', invite: 'please' };
    for (const [bad, status] of [
      [{ invite: 'nonsense' }, 403],
      [{ invite: '' }, 403],
      [{ name: 'a' }, 400],
      [{ name: '1ada' }, 400],
      [{ name: 'ada<b>' }, 400],
      [{ password: 'short' }, 400],
      [{ name: 7 }, 400],
    ] as const) {
      expect((await post('/api/signup', { ...good, ...bad })).status, JSON.stringify(bad)).toBe(
        status,
      );
    }
    expect(acme.store.count).toBe(0);
  });

  it('gives a name to one person', async () => {
    const tries = await Promise.all(
      Array.from({ length: 4 }, () =>
        post('/api/signup', { name: 'Ada', password: 'long enough', invite: 'please' }),
      ),
    );
    expect(tries.map((t) => t.status).sort()).toEqual([200, 409, 409, 409]);
    expect(fake.customers.size).toBe(1);
  });

  it('works while MuxLedger is down, and the address comes later', async () => {
    fake.down = true;
    const { cookie } = await join_('ada');
    expect((await fetch(`${base}/api/me`, { headers: { cookie } })).status).toBe(503);
    fake.down = false;
    expect((await me(cookie)).address).toMatch(/^W/);
    expect((await me(cookie)).address).toMatch(/^W/);
    expect(fake.customers.size).toBe(1);
  }, 60_000);
});

describe('signing in', () => {
  it('takes the right password only', async () => {
    const { password } = await join_('ada');
    expect((await post('/api/signin', { name: 'ada', password: 'wrong' })).status).toBe(401);
    expect((await post('/api/signin', { name: 'nobody', password })).status).toBe(401);
    const { status, cookie } = await post('/api/signin', { name: ' ADA ', password });
    expect(status).toBe(200);
    expect((await me(cookie)).name).toBe('ada');
  });

  it('lets nobody guess', async () => {
    const { password } = await join_('ada');
    for (let i = 0; i < 10; i++) await post('/api/signin', { name: 'ada', password: 'wrong' });
    expect((await post('/api/signin', { name: 'ada', password })).status).toBe(429);
  });

  it('believes only its own sessions, and only for a while', async () => {
    const { cookie } = await join_('ada');
    const other = await join_('bob');
    const [name, token] = cookie.split('=') as [string, string];
    const [, until, signature] = token.split('.');
    for (const forged of [
      '',
      `${name}=`,
      `${name}=${acme.store.byName('bob')!.id}.${until}.${signature}`,
      `${name}=${token.slice(0, -2)}xx`,
      `${name}=${token.replace(until!, String(Number(until) + 1))}`,
      `other=${token}`,
    ]) {
      const response = await fetch(`${base}/api/me`, { headers: { cookie: forged } });
      expect(response.status, forged).toBe(401);
    }
    expect((await me(other.cookie)).name).toBe('bob');
    expect(readSession(SECRET, makeSession(SECRET, 'u', 1_000), 999)).toBe('u');
    expect(readSession(SECRET, makeSession(SECRET, 'u', 1_000), 1_000)).toBeNull();
    expect(readSession('another secret', makeSession(SECRET, 'u', 1_000), 999)).toBeNull();
  });

  it('takes nothing from other sites', async () => {
    const { cookie } = await join_('ada');
    const body = { to: 'bob', asset: 'XLM', amount: '1', note: '', requestId: id() };
    for (const headers of [
      { origin: 'https://elsewhere.test' },
      { origin: 'null' },
      { origin: '' },
      { 'content-type': 'text/plain' },
      { 'content-type': 'application/x-www-form-urlencoded' },
    ]) {
      const { status } = await post('/api/send', body, cookie, headers as Record<string, string>);
      expect([403, 415], JSON.stringify(headers)).toContain(status);
    }
    expect((await post('/api/send', body)).status).toBe(401);
    expect(fake.calls.some((c) => c.path === '/v1/transfers')).toBe(false);
  });
});

describe('deposits', () => {
  it('are shown as soon as MuxLedger says so', async () => {
    const { cookie, ref } = await join_('ada');
    const events = await fetch(`${base}/api/events`, { headers: { cookie } });
    const reader = events.body!.getReader();
    let heard = '';
    const until = async (text: string) => {
      while (!heard.includes(text)) heard += new TextDecoder().decode((await reader.read()).value);
    };
    await until('event: lines');
    expect(await hook(fake.deposit(ref, 'XLM', 10n * XLM))).toBe(204);
    await until('event: changed');
    expect(heard).toContain('"title":"deposit.credited"');
    await reader.cancel();

    const mine = await me(cookie);
    expect(mine.balances.find((b) => b.asset === 'XLM')!.available).toBe('10.00');
    expect(mine.activity).toMatchObject([
      { kind: 'deposit', amount: '10.00', asset: 'XLM', status: 'done', txHash: 'ab'.repeat(32) },
    ]);
  });

  it('are not believed from anybody else', async () => {
    const { cookie, ref } = await join_('ada');
    const event = fake.deposit(ref, 'XLM', 10n * XLM);
    const body = JSON.stringify(event);
    expect(await hook(event, 't=1,v1=00')).toBe(400);
    expect(await hook(event, '')).toBe(400);
    expect(await hook(event, fake.sign(`${body} `))).toBe(400);
    expect(await hook(event, fake.sign(body, Math.floor(Date.now() / 1_000) - 900))).toBe(400);
    expect(acme.journal.lines(acme.store.byName('ada')!.id).some((l) => l.kind === 'webhook')).toBe(
      false,
    );
    expect((await me(cookie)).activity[0]!.txHash).toBeNull();
  });

  it('are heard once, and those of others are none of its business', async () => {
    const { ref } = await join_('ada');
    const event = fake.deposit(ref, 'XLM', XLM);
    expect(await hook(event)).toBe(204);
    expect(await hook(event)).toBe(204);
    const lines = acme.journal.lines(acme.store.byName('ada')!.id);
    expect(lines.filter((l) => l.kind === 'webhook')).toHaveLength(1);
    const stranger = { ...event, id: 'evt_x', data: { ...event.data, customer_id: id() } };
    expect(await hook(stranger as WebhookEvent)).toBe(204);
  });
});

describe('sending', () => {
  it('moves money to another user, once per click', async () => {
    const ada = await join_('ada');
    const bob = await join_('bob');
    await hook(fake.deposit(ada.ref, 'XLM', 10n * XLM));
    const body = { to: ' Bob ', asset: 'XLM', amount: '2.5', note: 'lunch', requestId: id() };
    const clicks = await Promise.all([1, 2, 3].map(() => post('/api/send', body, ada.cookie)));
    expect(clicks.map((c) => c.status)).toEqual([200, 200, 200]);
    expect((await balance(ada.cookie)).available).toBe('7.50');
    expect((await balance(bob.cookie)).available).toBe('2.50');
    expect((await me(ada.cookie)).activity[0]).toMatchObject({
      kind: 'sent',
      title: 'To bob',
      note: 'lunch',
      amount: '-2.50',
    });
    expect((await me(bob.cookie)).activity[0]).toMatchObject({
      kind: 'received',
      title: 'From ada',
      note: 'lunch',
      amount: '2.50',
    });
  });

  it('is refused in words', async () => {
    const ada = await join_('ada');
    await join_('bob');
    const send = (body: object) =>
      post(
        '/api/send',
        { to: 'bob', asset: 'XLM', amount: '1', note: '', requestId: id(), ...body },
        ada.cookie,
      );
    expect(await send({})).toMatchObject({
      status: 409,
      body: { error: 'You do not have that much.' },
    });
    expect((await send({ to: 'nobody' })).status).toBe(404);
    expect((await send({ to: 'ada' })).status).toBe(400);
    expect((await send({ amount: '-1' })).status).toBe(400);
    expect((await send({ amount: '1e9' })).status).toBe(400);
    expect((await send({ requestId: 'mine' })).status).toBe(400);
  });
});

describe('withdrawing', () => {
  const request = (password: string, more: object = {}) => ({
    asset: 'XLM',
    amount: '3',
    destination: DESTINATION,
    password,
    requestId: id(),
    ...more,
  });

  it('asks for the password, and pays once per click', async () => {
    const ada = await join_('ada');
    await hook(fake.deposit(ada.ref, 'XLM', 10n * XLM));
    expect((await post('/api/withdraw', request('wrong'), ada.cookie)).status).toBe(403);
    expect((await post('/api/withdraw', request(''), ada.cookie)).status).toBe(403);
    expect(fake.payouts).toHaveLength(0);

    const body = request(ada.password);
    const clicks = await Promise.all([1, 2, 3].map(() => post('/api/withdraw', body, ada.cookie)));
    expect(clicks.map((c) => c.status)).toEqual([200, 200, 200]);
    expect(fake.payouts).toHaveLength(1);
    expect(fake.payouts[0]).toMatchObject({ amount: '30000000', fee: '500000' });
    expect(await balance(ada.cookie)).toMatchObject({ available: '6.95', held: '3.05' });
    expect((await me(ada.cookie)).activity[0]).toMatchObject({
      kind: 'payout',
      status: 'under way',
      amount: '-3.00',
      fee: '0.05',
      txHash: null,
    });

    await hook(fake.settle(fake.payouts[0]!));
    expect(await balance(ada.cookie)).toMatchObject({ available: '6.95', held: '0.00' });
    const { activity } = await me(ada.cookie);
    expect(activity[0]).toMatchObject({ status: 'done', txHash: 'cd'.repeat(32) });
    expect(activity.filter((a) => a.kind !== 'deposit')).toHaveLength(1);
  });

  it('says why it was not made, and the money is there again', async () => {
    const ada = await join_('ada');
    await hook(fake.deposit(ada.ref, 'USDC', 10n * XLM));
    await post('/api/withdraw', request(ada.password, { asset: 'USDC' }), ada.cookie);
    await hook(fake.settle(fake.payouts[0]!, 'destination_no_trustline'));
    expect(await balance(ada.cookie, 'USDC')).toMatchObject({ available: '10.00', held: '0.00' });
    expect((await me(ada.cookie)).activity[0]).toMatchObject({
      status: 'failed',
      fee: null,
      note: 'Not made: that account does not accept this asset yet. The money is yours again.',
    });
  });

  it('wants an address, and as much as there is', async () => {
    const ada = await join_('ada');
    await hook(fake.deposit(ada.ref, 'XLM', 3n * XLM));
    for (const destination of ['', 'me', 'https://x', 'SA'.padEnd(56, 'A'), `G${'A'.repeat(20)}`]) {
      const { status } = await post(
        '/api/withdraw',
        request(ada.password, { destination }),
        ada.cookie,
      );
      expect([400, 429], destination).toContain(status);
    }
    expect(
      await post('/api/withdraw', request(ada.password, { amount: '2.96' }), ada.cookie),
    ).toMatchObject({ status: 409, body: { error: 'You do not have that much.' } });
    expect(fake.payouts).toHaveLength(0);
  });

  it('lets nobody guess the password there either', async () => {
    const ada = await join_('ada');
    await hook(fake.deposit(ada.ref, 'XLM', 10n * XLM));
    for (let i = 0; i < 10; i++) await post('/api/withdraw', request('wrong'), ada.cookie);
    expect((await post('/api/withdraw', request(ada.password), ada.cookie)).status).toBe(429);
    expect(fake.payouts).toHaveLength(0);
  });
});

describe('test money', () => {
  it('is given once, from what the business has', async () => {
    await acme.start();
    fake.deposit('acme_house', 'XLM', 12n * XLM);
    const ada = await join_('ada');
    expect((await me(ada.cookie)).gift).toEqual(['5.00 XLM', '1.00 USDC']);
    await Promise.all([1, 2, 3].map(() => post('/api/gift', {}, ada.cookie)));
    expect((await balance(ada.cookie)).available).toBe('5.00');
    expect((await me(ada.cookie)).gift).toEqual([]);
    expect((await me(ada.cookie)).activity[0]).toMatchObject({
      kind: 'gift',
      title: 'Test money from Acme',
    });
    expect((await post('/api/gift', {}, ada.cookie)).status).toBe(409);
    const bob = await join_('bob');
    expect((await post('/api/gift', {}, bob.cookie)).status).toBe(200);
    const eve = await join_('eve');
    expect((await post('/api/gift', {}, eve.cookie)).status).toBe(503);
    expect((await balance(eve.cookie)).available).toBe('0.00');
  });
});

describe('behind the scenes', () => {
  it('shows a user what was done for them, and never the key', async () => {
    const ada = await join_('ada');
    const bob = await join_('bob');
    await hook(fake.deposit(ada.ref, 'XLM', 10n * XLM));
    await post(
      '/api/withdraw',
      {
        asset: 'XLM',
        amount: '1',
        destination: DESTINATION,
        password: ada.password,
        requestId: id(),
      },
      ada.cookie,
    );
    const of = (name: string) => acme.journal.lines(acme.store.byName(name)!.id);
    expect(of('ada').map((l) => l.title)).toEqual(
      expect.arrayContaining(['POST /v1/customers', 'deposit.credited', 'POST /v1/withdrawals']),
    );
    expect(of('bob').map((l) => l.title)).toEqual(['POST /v1/customers']);
    const everything = JSON.stringify([of('ada'), of('bob')]);
    expect(everything).not.toContain(fake.apiKey);
    expect(everything).not.toContain(ada.password);
    expect(everything).not.toContain(fake.secret);
    expect(JSON.stringify(of('bob'))).not.toContain(ada.ref);
    expect(JSON.stringify(await me(bob.cookie))).not.toContain(fake.apiKey);
  });
});

describe('the server', () => {
  it('serves its page, and nothing that is not part of it', async () => {
    const page = await fetch(`${base}/`);
    expect(await page.text()).toContain('Acme Pay');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    for (const path of [
      '/../package.json',
      '/%2e%2e/package.json',
      '/acme.json',
      '/app.js/',
      '/x',
    ]) {
      expect((await fetch(base + path)).status, path).toBe(404);
    }
    const big = await post('/api/signin', { name: 'x'.repeat(20_000), password: 'x' });
    expect(big.status).toBe(413);
  });

  it('keeps what it knows, where nobody else reads it, and no passwords', async () => {
    const { cookie, password } = await join_('ada');
    stopAcme();
    await startAcme();
    expect((await me(cookie)).name).toBe('ada');
    expect(readFileSync(config.file, 'utf8')).not.toContain(password);
    expect(statSync(config.file).mode & 0o777).toBe(0o600);
  });

  it('counts per while', () => {
    const limiter = new Limiter();
    expect([1, 2, 3].map(() => limiter.take('a', 2, 1_000, 0))).toEqual([true, true, false]);
    expect(limiter.take('b', 2, 1_000, 0)).toBe(true);
    expect(limiter.take('a', 2, 1_000, 1_000)).toBe(true);
  });

  it('does not start without what it needs', () => {
    expect(() => loadConfig({})).toThrow('ACME_SECRET must be set');
    expect(() => loadConfig({ ACME_SECRET: 'short' })).toThrow('32 characters');
    const enough = { ACME_SECRET: SECRET, MUXLEDGER_URL: 'https://x', MUXLEDGER_API_KEY: 'k' };
    expect(loadConfig(enough).fee).toBe(0n);
    expect(() => loadConfig({ ...enough, ACME_FEE: 'much' })).toThrow('ACME_FEE');
    expect(() => loadConfig({ ...enough, ACME_GIFT: 'XLM' })).toThrow('ACME_GIFT');
  });
});
