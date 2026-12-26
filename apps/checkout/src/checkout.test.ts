import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MuxLedger, type WebhookEvent } from '@muxledger/sdk';
import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMuxLedger, USDC } from '../../acme/src/testing/fake-muxledger.js';
import { Checkout, type LinkView, type PageView, type ShopView } from './checkout.js';
import { CollectError, type Collector } from './collector.js';
import { type Config, loadConfig } from './config.js';
import type { Gifter } from './gift.js';
import { payAddress } from './links.js';
import { serve } from './server.js';
import { Store } from './store.js';
import { WalletError, type WalletPayments } from './wallet.js';

const XLM = 10_000_000n;

/** Test money, as it would be sent on the network: paid into the fake instead. */
class FakeGifter implements Gifter {
  readonly address = Keypair.random().publicKey();
  readonly sent: { to: string; amount: bigint }[] = [];
  /** Who the account is, at the fake: the gift arrives there. */
  ref = '';
  constructor(readonly fake: FakeMuxLedger) {}
  async send(to: string, amount: bigint): Promise<string> {
    this.sent.push({ to, amount });
    this.fake.deposit(this.ref, 'native', amount, { from: this.address });
    return 'ef'.repeat(32);
  }
}

/** A wallet's transactions, as the network would take them: checked by hash, never sent. */
class FakeWallets implements WalletPayments {
  readonly prepared: { from: string; to: string; amount: bigint }[] = [];
  readonly submitted: string[] = [];
  async prepare(p: { from: string; assetContract: string; to: string; amount: bigint }) {
    if (!p.from.startsWith('G')) throw new WalletError('not an account');
    this.prepared.push({ from: p.from, to: p.to, amount: p.amount });
    return {
      xdr: `xdr-${this.prepared.length}`,
      hash: `${this.prepared.length}`.padStart(64, '0'),
    };
  }
  async submit(signedXdr: string, hash: string) {
    this.submitted.push(signedXdr);
    return `tx-${hash.slice(-4)}`;
  }
}

/** What a subscriber allowed, as their account on the network would see it. */
class FakeCollector implements Collector {
  readonly publicKey = Keypair.random().publicKey();
  readonly taken: { account: string; ruleId: number; to: string; amount: bigint }[] = [];
  /** Rules taken off accounts, by `account/rule`. */
  readonly gone = new Set<string>();
  /** What the window still allows; unlimited if unset. */
  remaining: bigint | null = null;
  failNext: Error | null = null;
  async allowed({ account, ruleId }: { account: string; ruleId: number }) {
    if (this.gone.has(`${account}/${ruleId}`)) return null;
    return { remaining: this.remaining ?? 10n ** 30n };
  }
  async collect(p: { account: string; ruleId: number; token: string; to: string; amount: bigint }) {
    const error = this.failNext;
    this.failNext = null;
    if (error) throw error;
    this.taken.push({ account: p.account, ruleId: p.ruleId, to: p.to, amount: p.amount });
    return `${this.taken.length}`.padStart(64, 'a');
  }
}

let fake: FakeMuxLedger;
let collector: FakeCollector;
let directory: string;
let config: Config;
let checkout: Checkout;
let gifter: FakeGifter;
let wallets: FakeWallets;
let server: Server;
let base: string;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fake = await new FakeMuxLedger().start();
  gifter = new FakeGifter(fake);
  wallets = new FakeWallets();
  collector = new FakeCollector();
  directory = mkdtempSync(join(tmpdir(), 'checkout-'));
  config = loadConfig({
    MUXLEDGER_URL: fake.url,
    MUXLEDGER_API_KEY: fake.apiKey,
    MUXLEDGER_WEBHOOK_SECRET: fake.secret,
    CHECKOUT_SECRET: 's'.repeat(40),
    CHECKOUT_FILE: join(directory, 'checkout.json'),
    CHECKOUT_GIFT: '50',
    CHECKOUT_URL: 'http://localhost:4100',
    CHECKOUT_INSECURE_COOKIE: 'true',
  });
  const mux = new MuxLedger({ baseUrl: config.muxledgerUrl, apiKey: config.apiKey });
  checkout = new Checkout(mux, new Store(config.file), config, gifter, wallets, collector);
  server = serve(checkout, fileURLToPath(new URL('../public', import.meta.url)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  fake.stop();
  rmSync(directory, { recursive: true });
  vi.restoreAllMocks();
});

type Answer = { status: number; body: Record<string, unknown>; cookie: string };

async function post(path: string, body: object, cookie = ''): Promise<Answer> {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, cookie },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    cookie: (response.headers.get('set-cookie') ?? '').split(';')[0]!,
  };
}

async function get<T>(path: string, cookie = ''): Promise<T> {
  const response = await fetch(base + path, { headers: { cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

async function hook(event: WebhookEvent): Promise<number> {
  const body = JSON.stringify(event);
  const response = await fetch(`${base}/hooks/muxledger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-muxledger-signature': fake.sign(body) },
    body,
  });
  return response.status;
}

/** A shop whose account is made, with one link. */
async function shopWithLink(
  link: { title?: string; asset?: string; amount?: string; reusable?: string; every?: string } = {},
): Promise<{ cookie: string; ref: string; link: LinkView }> {
  const { cookie } = await post('/api/signup', {
    name: 'lagos_prints',
    password: 'a long password',
  });
  const ref = `shop_${checkout.store.shopByName('lagos_prints')!.id}`;
  await hook(fake.makeAccount(ref));
  const made = await post(
    '/api/links',
    { title: 'Poster, A2', asset: 'native', amount: '25', reusable: 'false', ...link },
    cookie,
  );
  expect(made.status).toBe(200);
  return { cookie, ref, link: made.body as unknown as LinkView };
}

/** Who a payer is, from their cookie: `payer=<id>.<until>.<signature>`. */
const payerIdOf = (cookie: string) => cookie.split('=')[1]!.split('.')[0]!;

describe('a shop', () => {
  it('is paid into an account it makes itself, and only links ask for money', async () => {
    const { cookie } = await post('/api/signup', {
      name: 'lagos_prints',
      password: 'a long password',
    });
    let shop = await get<ShopView>('/api/shop', cookie);
    expect(shop.account).toMatchObject({
      status: 'waiting',
      setUp: expect.stringMatching(/^https:/),
    });
    expect(shop.links).toEqual([]);
    // No link before the account is made: there would be nowhere to pay.
    const early = await post('/api/links', { title: 'x', asset: 'native', amount: '1' }, cookie);
    expect(early.status).toBe(409);

    await hook(fake.makeAccount(`shop_${checkout.store.shopByName('lagos_prints')!.id}`));
    shop = await get<ShopView>('/api/shop', cookie);
    expect(shop.account.status).toBe('ready');
    expect(shop.assets.map((a) => a.code)).toEqual(['XLM', 'USDC']);
  });

  it('gives every link its own address: the shop’s account with a number of its own', async () => {
    const { cookie, ref } = await shopWithLink();
    const second = (await post('/api/links', { title: 'Card', asset: USDC, amount: '3.5' }, cookie))
      .body as unknown as LinkView;
    const shop = await get<ShopView>('/api/shop', cookie);
    const [newest, oldest] = shop.links;
    expect(newest!.slug).toBe(second.slug);
    expect(newest).toMatchObject({ code: 'USDC', amount: '3.50', paid: false });
    expect(newest!.payTo).toMatch(/^W/);
    expect(newest!.payTo).not.toBe(oldest!.payTo);
    // Both are the shop's own account with a number, and neither number is the shop's own.
    const account = fake.byRef(ref);
    for (const link of shop.links) {
      const id = BigInt(checkout.store.link(link.slug)!.muxedId);
      expect(link.payTo).toBe(payAddress(account.address!, id));
      expect(id).not.toBe(account.muxedId);
    }
  });

  it('refuses what is not an amount, a title, or an asset it takes', async () => {
    const { cookie } = await shopWithLink();
    for (const bad of [
      { title: '', asset: 'native', amount: '1' },
      { title: 'x', asset: 'native', amount: '-1' },
      { title: 'x', asset: 'native', amount: 'ten' },
      { title: 'x', asset: 'BTC:GABC', amount: '1' },
    ]) {
      expect((await post('/api/links', bad, cookie)).status).toBe(400);
    }
  });

  it('cannot see or close another shop’s links', async () => {
    const { link } = await shopWithLink();
    const other = await post('/api/signup', { name: 'abuja_cakes', password: 'a long password' });
    expect((await post('/api/links/close', { slug: link.slug }, other.cookie)).status).toBe(404);
  });
});

describe('what arrives at a link', () => {
  it('is matched by its number, once, and marks a one-off link paid', async () => {
    const { cookie, ref, link } = await shopWithLink();
    const id = BigInt(checkout.store.link(link.slug)!.muxedId);
    const paid = fake.deposit(ref, 'native', 25n * XLM, { toMuxedId: id, txHash: 'ab'.repeat(32) });
    expect(await hook(paid)).toBe(204);
    expect(await hook(paid)).toBe(204);
    const shop = await get<ShopView>('/api/shop', cookie);
    expect(shop.links[0]).toMatchObject({ paid: true });
    expect(shop.links[0]!.received).toHaveLength(1);
    expect(shop.totals).toEqual([{ code: 'XLM', amount: '25.00' }]);
    const page = await get<PageView>(`/api/p/${link.slug}`);
    expect(page).toMatchObject({ done: true, paid: true, shop: 'lagos_prints' });
    // Nobody can pay it again.
    expect(
      (await post(`/api/p/${link.slug}/passkey`, { requestId: crypto.randomUUID() })).status,
    ).toBe(409);
  });

  it('is not counted when it is another asset, and adds up when it comes in parts', async () => {
    const { ref, link } = await shopWithLink();
    const id = BigInt(checkout.store.link(link.slug)!.muxedId);
    await hook(fake.deposit(ref, USDC, 25n * XLM, { toMuxedId: id }));
    await hook(fake.deposit(ref, 'native', 10n * XLM, { toMuxedId: id }));
    let page = await get<PageView>(`/api/p/${link.slug}`);
    expect(page.paid).toBe(false);
    expect(page.received.map((r) => r.counts)).toEqual([true, false]);
    await hook(fake.deposit(ref, 'native', 15n * XLM, { toMuxedId: id }));
    page = await get<PageView>(`/api/p/${link.slug}`);
    expect(page.paid).toBe(true);
  });

  it('is left alone when it is paid at another number, or at none', async () => {
    const { ref, link } = await shopWithLink();
    await hook(fake.deposit(ref, 'native', 25n * XLM, { toMuxedId: 1n }));
    await hook(fake.deposit(ref, 'native', 25n * XLM));
    await hook(fake.deposit(ref, 'native', 25n * XLM, { toTheirAddress: true }));
    expect((await get<PageView>(`/api/p/${link.slug}`)).received).toEqual([]);
  });

  it('is found without a webhook, by reading the account', async () => {
    const { ref, link } = await shopWithLink({ reusable: 'true' });
    const id = BigInt(checkout.store.link(link.slug)!.muxedId);
    fake.deposit(ref, 'native', 25n * XLM, { toMuxedId: id });
    fake.deposit(ref, 'native', 25n * XLM, { toMuxedId: id });
    fake.deposit(ref, 'native', 5n * XLM, { toMuxedId: id });
    await checkout.sync();
    await checkout.sync();
    const page = await get<PageView>(`/api/p/${link.slug}`);
    // A price tag stays open, and counts only what paid the price.
    expect(page).toMatchObject({ done: false, paid: false });
    expect(page.received.map((r) => r.counts)).toEqual([false, true, true]);
  });

  it('is believed only when MuxLedger signed it', async () => {
    const { ref, link } = await shopWithLink();
    const id = BigInt(checkout.store.link(link.slug)!.muxedId);
    const body = JSON.stringify(fake.deposit(ref, 'native', 25n * XLM, { toMuxedId: id }));
    const response = await fetch(`${base}/hooks/muxledger`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-muxledger-signature': 't=1,v1=00' },
      body,
    });
    expect(response.status).toBe(400);
    expect((await get<PageView>(`/api/p/${link.slug}`)).received).toEqual([]);
  });
});

describe('paying with a passkey', () => {
  it('makes an account of their own first, then asks them to approve the exact payment', async () => {
    const { link } = await shopWithLink();
    const first = await post(`/api/p/${link.slug}/passkey`, { requestId: crypto.randomUUID() });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ next: 'set_up', url: expect.stringMatching(/^https:/) });
    const payer = first.cookie;
    const payerId = payerIdOf(payer);
    expect(checkout.store.payer(payerId)).toBeDefined();
    let page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.payer).toMatchObject({ account: 'waiting' });

    gifter.ref = `payer_${payerId}`;
    await hook(fake.makeAccount(`payer_${payerId}`));
    const requestId = crypto.randomUUID();
    const second = await post(`/api/p/${link.slug}/passkey`, { requestId }, payer);
    expect(second.body).toMatchObject({
      next: 'approve',
      url: expect.stringMatching(/^https:\/\/sign/),
    });
    // They held nothing: test XLM, once.
    expect(gifter.sent).toEqual([
      { to: fake.byRef(`payer_${payerId}`).address, amount: 50n * XLM },
    ]);
    const payment = fake.payments[0]!;
    expect(payment).toMatchObject({
      asset: 'native',
      amount: String(25n * XLM),
      destination: link.payTo,
    });
    // The same click twice is one payment.
    const again = await post(`/api/p/${link.slug}/passkey`, { requestId }, payer);
    expect(again.body).toMatchObject({ url: second.body['url'] });
    expect(fake.payments).toHaveLength(1);

    page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.payer).toMatchObject({
      account: 'ready',
      approve: second.body['url'],
      balance: '50.00 XLM',
    });
    expect(page.gift).toBeNull();
    await hook(fake.settle(payment, 'declined'));
    page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.payer).toMatchObject({ approve: null, last: { status: 'declined' } });
  });

  it('is not given test money twice, nor for USDC', async () => {
    const { cookie, link } = await shopWithLink({ amount: '15' });
    const usdc = (await post('/api/links', { title: 'Card', asset: USDC, amount: '2' }, cookie))
      .body as unknown as LinkView;
    const first = await post(`/api/p/${link.slug}/passkey`, { requestId: crypto.randomUUID() });
    const payer = first.cookie;
    const ref = `payer_${payerIdOf(payer)}`;
    gifter.ref = ref;
    await hook(fake.makeAccount(ref));
    await post(`/api/p/${link.slug}/passkey`, { requestId: crypto.randomUUID() }, payer);
    const usdcTry = await post(
      `/api/p/${usdc.slug}/passkey`,
      { requestId: crypto.randomUUID() },
      payer,
    );
    expect(usdcTry.status).toBe(409);
    expect(String(usdcTry.body['error'])).toMatch(/less than that/);
    expect(gifter.sent).toHaveLength(1);
  });
});

describe('paying from a wallet', () => {
  it('sends only the transaction this app wrote for this link, once', async () => {
    const { link } = await shopWithLink();
    const from = Keypair.random().publicKey();
    const prepared = await post(`/api/p/${link.slug}/wallet`, { from });
    expect(prepared.status).toBe(200);
    expect(wallets.prepared).toEqual([{ from, to: link.payTo, amount: 25n * XLM }]);
    const hash = String(prepared.body['hash']);

    expect(
      (await post(`/api/p/${link.slug}/wallet/submit`, { xdr: 'x', hash: 'f'.repeat(64) })).status,
    ).toBe(409);
    const sent = await post(`/api/p/${link.slug}/wallet/submit`, { xdr: 'signed', hash });
    expect(sent.body).toEqual({ txHash: expect.stringMatching(/^tx-/) });
    expect((await post(`/api/p/${link.slug}/wallet/submit`, { xdr: 'signed', hash })).status).toBe(
      409,
    );
    expect(wallets.submitted).toEqual(['signed']);
  });

  it('says what the wallet or the network said', async () => {
    const { link } = await shopWithLink();
    const answer = await post(`/api/p/${link.slug}/wallet`, { from: 'not an address' });
    expect(answer).toMatchObject({ status: 409, body: { error: 'not an account' } });
  });
});

describe('a subscription', () => {
  const DAY = 86_400;

  /** A shop with a subscription link, and a payer whose account is made. */
  async function subscriber(every = String(DAY)) {
    const { cookie: shop, ref, link } = await shopWithLink({ amount: '5', every });
    const first = await post(`/api/p/${link.slug}/subscribe`, { requestId: crypto.randomUUID() });
    expect(first.body).toMatchObject({ next: 'set_up' });
    const payer = first.cookie;
    const payerId = payerIdOf(payer);
    gifter.ref = `payer_${payerId}`;
    await hook(fake.makeAccount(`payer_${payerId}`));
    return { cookie: shop, ref, link, payer, address: fake.byRef(`payer_${payerId}`).address! };
  }

  /** They allowed it, on the signing page: rule 3 on their account. */
  async function allowed(payer: string, link: LinkView) {
    const asked = await post(
      `/api/p/${link.slug}/subscribe`,
      { requestId: crypto.randomUUID() },
      payer,
    );
    expect(asked.body).toMatchObject({ next: 'approve' });
    await hook(fake.allow(fake.allowances[0]!, 'active', 3));
    await checkout.collect();
  }

  /** As if its period were over. */
  const due = () => {
    for (const s of checkout.store.liveSubscriptions)
      s.nextAt = new Date(Date.now() - 1).toISOString();
  };

  it('is offered for an hour, a day, a week or 30 days', async () => {
    const { cookie, link } = await shopWithLink({ every: String(DAY) });
    expect(link).toMatchObject({ every: DAY, reusable: true, subscribers: [] });
    const odd = await post(
      '/api/links',
      { title: 'x', asset: 'native', amount: '1', every: '100' },
      cookie,
    );
    expect(odd.status).toBe(400);
    const page = await get<PageView>(`/api/p/${link.slug}`);
    expect(page).toMatchObject({ every: DAY, subscribe: true, subscription: null });
  });

  it('asks them to allow exactly the link: its amount, each period, to the shop, for this key', async () => {
    const { ref, link, payer } = await subscriber();
    const requestId = crypto.randomUUID();
    const asked = await post(`/api/p/${link.slug}/subscribe`, { requestId }, payer);
    expect(asked.body).toMatchObject({
      next: 'approve',
      url: expect.stringMatching(/^https:\/\/sign/),
    });
    expect(fake.allowances).toHaveLength(1);
    expect(fake.allowances[0]).toMatchObject({
      asset: 'native',
      amount: String(5n * XLM),
      per_period: String(5n * XLM),
      period_seconds: DAY,
      // The shop's account: what is taken goes to the link's number at it.
      destination: fake.byRef(ref).address,
      spender: collector.publicKey,
    });
    // Enough for the first payment: test XLM, once.
    expect(gifter.sent).toHaveLength(1);
    // The same click twice is one allowance.
    const again = await post(`/api/p/${link.slug}/subscribe`, { requestId }, payer);
    expect(again.body).toMatchObject({ url: asked.body['url'] });
    expect(fake.allowances).toHaveLength(1);
    const page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription).toMatchObject({ status: 'waiting', approve: asked.body['url'] });
    // Nothing is taken before they allowed it.
    await checkout.collect();
    expect(collector.taken).toEqual([]);
  });

  it('is paid at once when they allowed it, then once each period, at the link’s address', async () => {
    const { link, payer, address } = await subscriber();
    await allowed(payer, link);
    expect(collector.taken).toEqual([
      { account: address, ruleId: 3, to: link.payTo, amount: 5n * XLM },
    ]);
    let page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription).toMatchObject({ status: 'active', ruleId: 3, approve: null });
    expect(page.subscription!.collected).toHaveLength(1);
    const next = Date.parse(page.subscription!.nextAt!);
    expect(next - Date.now()).toBeGreaterThan((DAY - 60) * 1_000);
    // Not again before it is due.
    await checkout.collect();
    expect(collector.taken).toHaveLength(1);
    due();
    await checkout.collect();
    expect(collector.taken).toHaveLength(2);
    // Once is enough to subscribe.
    const twice = await post(
      `/api/p/${link.slug}/subscribe`,
      { requestId: crypto.randomUUID() },
      payer,
    );
    expect(twice.status).toBe(409);
    page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription!.collected).toHaveLength(2);
  });

  it('is tried again later when their account says no, and the shop sees why', async () => {
    const { cookie, link, payer } = await subscriber();
    collector.failNext = new CollectError('The subscriber’s account holds less than that.');
    await allowed(payer, link);
    expect(collector.taken).toEqual([]);
    const shop = await get<ShopView>('/api/shop', cookie);
    expect(shop.links[0]!.subscribers[0]).toMatchObject({
      status: 'active',
      paid: 0,
      lastError: 'The subscriber’s account holds less than that.',
    });
    expect(Date.parse(shop.links[0]!.subscribers[0]!.nextAt!) - Date.now()).toBeLessThanOrEqual(
      15 * 60_000,
    );
    // When the network's window is not quite over, nothing is tried, and nothing is said.
    collector.remaining = 1n;
    due();
    await checkout.collect();
    expect(collector.taken).toEqual([]);
    collector.remaining = null;
    due();
    await checkout.collect();
    expect(collector.taken).toHaveLength(1);
  });

  it('ends when they say so: nothing more is taken, and they take the allowance off', async () => {
    const { link, payer, address } = await subscriber();
    await allowed(payer, link);
    const ended = await post(`/api/p/${link.slug}/unsubscribe`, {}, payer);
    expect(ended.body).toMatchObject({ url: expect.stringMatching(/^https:\/\/sign/) });
    let page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription).toMatchObject({ status: 'stopped', end: ended.body['url'] });
    due();
    await checkout.collect();
    expect(collector.taken).toHaveLength(1);
    await hook(fake.allow(fake.allowances[0]!, 'ended'));
    page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription).toMatchObject({ status: 'ended', end: null });
    // And they may subscribe again.
    expect(page.subscribe).toBe(true);
    expect(address).toMatch(/^C/);
  });

  it('ends when the rule is gone from their account, however that came about', async () => {
    const { link, payer, address } = await subscriber();
    await allowed(payer, link);
    collector.gone.add(`${address}/3`);
    due();
    await checkout.collect();
    expect(collector.taken).toHaveLength(1);
    const page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription!.status).toBe('ended');
  });

  it('can be stopped by its shop, and by no other', async () => {
    const { cookie, link, payer } = await subscriber();
    await allowed(payer, link);
    const id = checkout.store.subscriptionsOf(link.slug)[0]!.id;
    const other = await post('/api/signup', { name: 'abuja_cards', password: 'another password' });
    expect((await post('/api/subscribers/stop', { id }, other.cookie)).status).toBe(404);
    expect((await post('/api/subscribers/stop', { id }, cookie)).status).toBe(200);
    due();
    await checkout.collect();
    expect(collector.taken).toHaveLength(1);
    // The allowance is still the subscriber's to take off their account.
    const page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription).toMatchObject({ status: 'stopped', ruleId: expect.any(Number) });
    const end = await post(`/api/p/${link.slug}/unsubscribe`, {}, payer);
    expect(end.status).toBe(200);
    expect(end.body.url).toMatch(/^http/);
  });

  it('is found without a webhook', async () => {
    const { link, payer } = await subscriber();
    await post(`/api/p/${link.slug}/subscribe`, { requestId: crypto.randomUUID() }, payer);
    fake.allow(fake.allowances[0]!, 'active', 4);
    await checkout.sync();
    expect(collector.taken).toMatchObject([{ ruleId: 4 }]);
  });

  it('is declined, and nothing is taken', async () => {
    const { link, payer } = await subscriber();
    await post(`/api/p/${link.slug}/subscribe`, { requestId: crypto.randomUUID() }, payer);
    await hook(fake.allow(fake.allowances[0]!, 'declined'));
    await checkout.collect();
    expect(collector.taken).toEqual([]);
    const page = await get<PageView>(`/api/p/${link.slug}`, payer);
    expect(page.subscription!.status).toBe('declined');
  });
});

describe('the server', () => {
  it('serves the pay page for any link, and only its own scripts', async () => {
    const { link } = await shopWithLink();
    const response = await fetch(`${base}/p/${link.slug}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('/pay.js');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect((await fetch(`${base}/api/p/nothinghere2`)).status).toBe(404);
  });

  it('takes nothing from other sites', async () => {
    const { link } = await shopWithLink();
    const response = await fetch(`${base}/api/p/${link.slug}/passkey`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.test' },
      body: JSON.stringify({ requestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(403);
  });
});
