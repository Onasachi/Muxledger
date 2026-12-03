import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebhookEvent } from '@muxledger/sdk';
import {
  Account,
  encodeMuxedContractAddress,
  Keypair,
  MuxedAccount,
  StrKey,
} from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Acme, type Overview } from './acme.js';
import { Limiter, makeSession, readSession } from './auth.js';
import { type Config, loadConfig } from './config.js';
import type { Gifter } from './gift.js';
import { Journal } from './journal.js';
import { connect } from './muxledger.js';
import { serve } from './server.js';
import { Store } from './store.js';
import { FakeMuxLedger, USDC } from './testing/fake-muxledger.js';

const XLM = 10_000_000n;
const SECRET = 's'.repeat(40);

let fake: FakeMuxLedger;
let directory: string;
let config: Config;
let acme: Acme;
let server: Server;
let base: string;

/** Test money, as it would be sent on the network: written down instead. */
class FakeGifter implements Gifter {
  readonly address = Keypair.random().publicKey();
  readonly sent: { to: string; amount: bigint }[] = [];
  broken = false;
  async send(to: string, amount: bigint): Promise<string> {
    if (this.broken) throw new Error('the network refused the transaction');
    this.sent.push({ to, amount });
    return 'ef'.repeat(32);
  }
}
let gifter: FakeGifter;

async function startAcme(): Promise<void> {
  const journal = new Journal();
  acme = new Acme(connect(config, journal), new Store(config.file), journal, config, gifter);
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
  gifter = new FakeGifter();
  directory = mkdtempSync(join(tmpdir(), 'acme-'));
  config = loadConfig({
    MUXLEDGER_URL: fake.url,
    MUXLEDGER_API_KEY: fake.apiKey,
    MUXLEDGER_WEBHOOK_SECRET: fake.secret,
    ACME_SECRET: SECRET,
    ACME_FILE: join(directory, 'acme.json'),
    ACME_INVITE: 'please',
    ACME_GIFT: '5',
    ACME_URL: 'http://localhost:4000',
    ACME_EXPLORER_URL: 'https://explorer.test/tx/',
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

async function hook(event: WebhookEvent, signature?: string): Promise<number> {
  const body = JSON.stringify(event);
  const response = await fetch(`${base}/hooks/muxledger`, {
    method: 'POST',
    headers: { 'x-muxledger-signature': signature ?? fake.sign(body) },
    body,
  });
  return response.status;
}

/** Signed up, and made their account on the signing page. */
async function ready(name: string, kind: 'passkey' | 'wallet' = 'passkey') {
  const user = await join_(name);
  expect(await hook(fake.makeAccount(user.ref, kind))).toBe(204);
  const mine = await me(user.cookie);
  return { ...user, address: mine.account.address!, paidAt: mine.account.depositAddress! };
}

const id = () => crypto.randomUUID();

describe('signing up', () => {
  it('asks MuxLedger for an account of their own, and shows where they make it', async () => {
    const { cookie, ref } = await join_('ada');
    const mine = await me(cookie);
    expect(mine).toMatchObject({
      name: 'ada',
      account: { status: 'waiting', kind: null, address: null, depositAddress: null },
      balances: [],
      activity: [],
    });
    expect(mine.account.setUp).toMatch(/^https:\/\/sign\.test\/s\//);
    const asked = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/accounts');
    expect(asked).toMatchObject({
      key: `account-${acme.store.byName('ada')!.id}`,
      body: { external_ref: ref, return_url: 'http://localhost:4000/' },
    });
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
    expect(fake.accounts.size).toBe(1);
  });

  it('works while MuxLedger is down, and the account comes later', async () => {
    fake.down = true;
    const { cookie } = await join_('ada');
    expect((await fetch(`${base}/api/me`, { headers: { cookie } })).status).toBe(503);
    fake.down = false;
    expect((await me(cookie)).account.setUp).toMatch(/^https:/);
    expect((await me(cookie)).account.setUp).toMatch(/^https:/);
    expect(fake.accounts.size).toBe(1);
  }, 60_000);

  it('gives a new link to make it when the first one is about to expire', async () => {
    const { cookie } = await join_('ada');
    const first = (await me(cookie)).account.setUp;
    const user = acme.store.byName('ada')!;
    user.account!.setUpAt = new Date(Date.now() - 6.5 * 86_400_000).toISOString();
    const second = (await me(cookie)).account.setUp;
    expect(second).toMatch(/^https:\/\/sign\.test\/s\//);
    expect(second).not.toBe(first);
    expect(fake.calls.filter((c) => c.path.endsWith('/set-up-links'))).toHaveLength(1);
    expect((await me(cookie)).account.setUp).toBe(second);
  });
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
    const { cookie } = await ready('ada');
    const body = {
      to: Keypair.random().publicKey(),
      asset: 'native',
      amount: '1',
      requestId: id(),
    };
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
    expect(fake.payments).toHaveLength(0);
  });
});

describe('the account', () => {
  it('is theirs once they made it: its address, and the one they are paid at', async () => {
    const { cookie, address, paidAt } = await ready('ada');
    const mine = await me(cookie);
    expect(mine.account).toMatchObject({ status: 'ready', kind: 'passkey', setUp: null });
    expect(address).toMatch(/^C[A-Z2-7]{55}$/);
    expect(paidAt).toMatch(/^W[A-Z2-7]{68}$/);
    expect(mine.balances.map((b) => `${b.code} ${b.balance}`)).toEqual(['XLM 0.00', 'USDC 0.00']);
  });

  it('of a wallet is the wallet’s own, paid at an M address', async () => {
    const { cookie, address, paidAt } = await ready('ada', 'wallet');
    expect(address).toMatch(/^G/);
    expect(paidAt).toMatch(/^M/);
    expect((await me(cookie)).account.kind).toBe('wallet');
  });
});

describe('deposits', () => {
  it('are shown as soon as MuxLedger says so', async () => {
    const { cookie, ref } = await ready('ada');
    const events = await fetch(`${base}/api/events`, { headers: { cookie } });
    const reader = events.body!.getReader();
    let heard = '';
    const until = async (text: string) => {
      while (!heard.includes(text)) heard += new TextDecoder().decode((await reader.read()).value);
    };
    await until('event: lines');
    const tx = 'ab'.repeat(32);
    expect(
      await hook(fake.deposit(ref, 'native', 10n * XLM, { toTheirAddress: true, txHash: tx })),
    ).toBe(204);
    await until('event: changed');
    expect(heard).toContain('"title":"deposit.received"');
    await reader.cancel();

    const mine = await me(cookie);
    expect(mine.balances.find((b) => b.code === 'XLM')!.balance).toBe('10.00');
    expect(mine.activity).toMatchObject([
      { kind: 'deposit', amount: '10.00', asset: 'XLM', status: 'done', txHash: tx },
    ]);
  });

  it('are not believed from anybody else', async () => {
    const { ref } = await ready('ada');
    const event = fake.deposit(ref, 'native', 10n * XLM);
    const body = JSON.stringify(event);
    expect(await hook(event, 't=1,v1=00')).toBe(400);
    expect(await hook(event, '')).toBe(400);
    expect(await hook(event, fake.sign(`${body} `))).toBe(400);
    expect(await hook(event, fake.sign(body, Math.floor(Date.now() / 1_000) - 900))).toBe(400);
    const lines = acme.journal.lines(acme.store.byName('ada')!.id);
    expect(lines.filter((l) => l.kind === 'webhook').map((l) => l.title)).toEqual([
      'account.ready',
    ]);
  });

  it('are heard once, and those of others are none of its business', async () => {
    const { ref } = await ready('ada');
    const event = fake.deposit(ref, 'native', XLM);
    expect(await hook(event)).toBe(204);
    expect(await hook(event)).toBe(204);
    const lines = acme.journal.lines(acme.store.byName('ada')!.id);
    expect(lines.filter((l) => l.title === 'deposit.received')).toHaveLength(1);
    const stranger = {
      ...event,
      id: 'evt_x',
      data: { deposit: { ...(event.data as { deposit: object }).deposit, account_id: id() } },
    };
    expect(await hook(stranger as WebhookEvent)).toBe(204);
  });

  it('from another user say who', async () => {
    const ada = await ready('ada');
    const bob = await ready('bob');
    await hook(fake.deposit(ada.ref, USDC, 3n * XLM, { from: bob.address }));
    expect((await me(ada.cookie)).activity).toMatchObject([
      { kind: 'received', title: 'From bob', amount: '3.00', asset: 'USDC' },
    ]);
  });
});

describe('sending', () => {
  it('asks the user to approve it, once per click, and nothing moves until they do', async () => {
    const ada = await ready('ada');
    const bob = await ready('bob');
    await hook(fake.deposit(ada.ref, 'native', 10n * XLM));
    const requestId = id();
    const ask = () =>
      post('/api/send', { to: 'bob', asset: 'native', amount: '2.5', requestId }, ada.cookie);
    const first = await ask();
    expect(first.status).toBe(200);
    expect(first.body.approve).toMatch(/^https:\/\/sign\.test\/s\//);
    // The same click again: the same payment, and the same link.
    expect((await ask()).body.approve).toBe(first.body.approve);
    expect(fake.payments).toHaveLength(1);
    const [payment] = fake.payments;
    // To bob's address: his account, with his number.
    expect(payment).toMatchObject({
      destination: bob.paidAt,
      amount: '25000000',
      asset: 'native',
      return_url: 'http://localhost:4000/',
    });
    let mine = await me(ada.cookie);
    expect(mine.balances.find((b) => b.code === 'XLM')!.balance).toBe('10.00');
    expect(mine.activity[0]).toMatchObject({
      kind: 'sent',
      title: 'To bob',
      amount: '-2.50',
      status: 'waiting',
      approve: first.body.approve,
    });

    expect(await hook(fake.settle(payment!, 'confirmed'))).toBe(204);
    mine = await me(ada.cookie);
    expect(mine.balances.find((b) => b.code === 'XLM')!.balance).toBe('7.50');
    expect(mine.activity[0]).toMatchObject({
      status: 'done',
      approve: null,
      txHash: 'cd'.repeat(32),
    });
  });

  it('goes to any address on Stellar, numbered ones too', async () => {
    const ada = await ready('ada');
    const account = Keypair.random().publicKey();
    const contract = StrKey.encodeContract(Keypair.random().rawPublicKey());
    const addresses = [
      account,
      contract,
      new MuxedAccount(new Account(account, '0'), '7').accountId(),
      encodeMuxedContractAddress(contract, '1000000042'),
    ];
    expect(addresses.map((a) => a[0])).toEqual(['G', 'C', 'M', 'W']);
    for (const to of addresses) {
      const { status } = await post(
        '/api/send',
        { to, asset: USDC, amount: '1', requestId: id() },
        ada.cookie,
      );
      expect(status, to).toBe(200);
      expect(fake.payments[0]).toMatchObject({ destination: to, asset: USDC });
    }
  });

  it('says when it was declined, or failed, and that nothing left', async () => {
    const ada = await ready('ada');
    for (const outcome of ['declined', 'failed'] as const) {
      await post(
        '/api/send',
        { to: Keypair.random().publicKey(), asset: 'native', amount: '1', requestId: id() },
        ada.cookie,
      );
      await hook(fake.settle(fake.payments[0]!, outcome));
      const [last] = (await me(ada.cookie)).activity;
      expect(last).toMatchObject({ status: 'failed', approve: null });
      expect(last!.note).toContain('Nothing left your account.');
    }
  });

  it('is refused in words', async () => {
    const ada = await ready('ada');
    await join_('carol');
    const send = (fields: object) =>
      post('/api/send', { asset: 'native', amount: '1', requestId: id(), ...fields }, ada.cookie);
    for (const [fields, status, words] of [
      [{ to: 'nobody' }, 404, 'Nobody has that name here.'],
      [{ to: 'ada' }, 400, 'That is you.'],
      [{ to: 'carol' }, 409, 'carol has not made their account yet.'],
      [{ to: 'carol', amount: 'much' }, 400, 'That is not an amount. For example: 2.50'],
      [{ to: 'carol', amount: '0' }, 400, 'That is not an amount. For example: 2.50'],
      [{ to: 'carol', requestId: 'x' }, 400, 'Please load the page again.'],
      [{ to: Keypair.random().publicKey(), asset: 'BTC' }, 409, 'Acme does not have that asset.'],
    ] as const) {
      const answer = await send(fields);
      expect(answer.status, JSON.stringify(fields)).toBe(status);
      expect(answer.body.error).toBe(words);
    }
    const carol = acme.store.byName('carol')!;
    const before = await post(
      '/api/send',
      { to: Keypair.random().publicKey(), asset: 'native', amount: '1', requestId: id() },
      (await post('/api/signin', { name: 'carol', password: 'password of carol' })).cookie,
    );
    expect(before.status).toBe(409);
    expect(before.body.error).toBe('Make your account first.');
    expect(carol.waiting).toBeUndefined();
    expect(fake.payments).toHaveLength(0);
  });
});

describe('test money', () => {
  it('is sent once, on the network, to their account', async () => {
    const ada = await ready('ada');
    expect((await me(ada.cookie)).gift).toBe('5.00 XLM');
    expect((await post('/api/gift', {}, ada.cookie)).status).toBe(200);
    expect(gifter.sent).toEqual([{ to: ada.address, amount: 5n * XLM }]);
    const again = await post('/api/gift', {}, ada.cookie);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('You had yours.');
    expect((await me(ada.cookie)).gift).toBeNull();
    const line = acme.journal.lines(acme.store.byName('ada')!.id).find((l) => l.kind === 'chain');
    expect(line).toMatchObject({ status: 200, response: { tx_hash: 'ef'.repeat(32) } });
    // It arrives as any payment would: MuxLedger reports it.
    await hook(fake.deposit(ada.ref, 'native', 5n * XLM, { from: gifter.address }));
    expect((await me(ada.cookie)).activity[0]).toMatchObject({
      kind: 'gift',
      title: 'Test money from Acme',
      amount: '5.00',
    });
  });

  it('waits until they made their account, and is theirs again if it could not be sent', async () => {
    const ada = await join_('ada');
    const early = await post('/api/gift', {}, ada.cookie);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('Make your account first.');
    await hook(fake.makeAccount(ada.ref));
    gifter.broken = true;
    expect((await post('/api/gift', {}, ada.cookie)).status).toBe(503);
    expect((await me(ada.cookie)).gift).toBe('5.00 XLM');
    gifter.broken = false;
    expect((await post('/api/gift', {}, ada.cookie)).status).toBe(200);
    expect(gifter.sent).toHaveLength(1);
  });
});

describe('behind the scenes', () => {
  it('shows a user what was done for them, and never the key', async () => {
    const ada = await ready('ada');
    const bob = await join_('bob');
    await hook(fake.deposit(ada.ref, 'native', 10n * XLM));
    await post(
      '/api/send',
      { to: Keypair.random().publicKey(), asset: 'native', amount: '1', requestId: id() },
      ada.cookie,
    );
    const of = (name: string) => acme.journal.lines(acme.store.byName(name)!.id);
    const paymentsPath = `POST /v1/accounts/${fake.byRef(ada.ref).id}/payments`;
    expect(of('ada').map((l) => l.title)).toEqual(
      expect.arrayContaining([
        'POST /v1/accounts',
        'account.ready',
        'deposit.received',
        paymentsPath,
      ]),
    );
    expect(of('bob').map((l) => l.title)).toEqual(['POST /v1/accounts']);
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

  it('tells which business it is, and whether it has a pooled account', async () => {
    expect(await acme.start()).toEqual({ business: 'Acme', pooled: false });
    fake.pooled = true;
    expect(await acme.start()).toEqual({ business: 'Acme', pooled: true });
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
    expect(loadConfig(enough)).toMatchObject({ gift: 0n, url: 'http://localhost:4000' });
    expect(loadConfig({ ...enough, ACME_GIFT: 'XLM=5' }).gift).toBe(5n * XLM);
    expect(() => loadConfig({ ...enough, ACME_GIFT: 'XLM' })).toThrow('ACME_GIFT');
    expect(() => loadConfig({ ...enough, ACME_GIFT: 'USDC=1' })).toThrow('ACME_GIFT');
    expect(() => loadConfig({ ...enough, ACME_GIFT_SECRET: 'nope' })).toThrow('ACME_GIFT_SECRET');
  });
});
