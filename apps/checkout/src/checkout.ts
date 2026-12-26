import { randomUUID } from 'node:crypto';
import {
  type Account,
  type AssetInfo,
  type MuxLedger,
  MuxLedgerConnectionError,
  MuxLedgerError,
  verifyWebhook,
  type WebhookEvent,
  WebhookVerificationError,
} from '@muxledger/sdk';
import { checkPassword, hashPassword } from './auth.js';
import { CollectError, type Collector } from './collector.js';
import type { Config } from './config.js';
import type { Gifter } from './gift.js';
import { newMuxedId, newSlug, payAddress, SLUG } from './links.js';
import type {
  Collected,
  OwnAccount,
  Payer,
  PayLink,
  Received,
  Shop,
  Store,
  Subscription,
} from './store.js';
import { formatAmount, parseAmount } from './units.js';
import { WalletError, type WalletPayments } from './wallet.js';

/** Something that people are told, in these words. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A link as its shop sees it. */
export interface LinkView {
  slug: string;
  url: string;
  title: string;
  code: string;
  amount: string;
  /** Where it is paid: the shop's account with the link's number. */
  payTo: string;
  reusable: boolean;
  /** A subscription: paid every this many seconds. Null for a link paid as it is opened. */
  every: number | null;
  closed: boolean;
  /** For a link paid once: whether that much arrived, in its asset. */
  paid: boolean;
  received: ReceivedView[];
  /** Who subscribed, newest first. */
  subscribers: SubscriberView[];
  createdAt: string;
}

/** A subscriber, as the shop sees them. */
export interface SubscriberView {
  id: string;
  /** Their account; null until they allowed it. */
  address: string | null;
  status: Subscription['status'];
  nextAt: string | null;
  /** How many payments were taken, and what the last try said if it failed. */
  paid: number;
  lastError: string | null;
  createdAt: string;
}

/** A subscription, as its subscriber sees it. */
export interface SubscriptionView {
  status: Subscription['status'];
  /** Where to approve it, while it waits. */
  approve: string | null;
  /** Where to end it on their account, once they asked to. */
  end: string | null;
  ruleId: number | null;
  nextAt: string | null;
  collected: (Collected & { amountShown: string })[];
}

export interface ReceivedView {
  code: string;
  amount: string;
  /** False: not the link's asset, or less than its amount. It is in the shop's account all the same. */
  counts: boolean;
  from: string | null;
  txHash: string;
  at: string;
}

export interface ShopView {
  name: string;
  account: {
    status: 'waiting' | 'ready';
    kind: 'passkey' | 'wallet' | null;
    address: string | null;
    /** Where they make it, while they have not. */
    setUp: string | null;
  };
  /** What links can ask for. */
  assets: { asset: string; code: string }[];
  /** Whether links can be subscriptions. */
  subscriptions: boolean;
  links: LinkView[];
  /** What arrived through links, by asset code. */
  totals: { code: string; amount: string }[];
  explorerUrl: string | null;
}

/** A link as anybody who opens it sees it. */
export interface PageView {
  slug: string;
  shop: string;
  title: string;
  code: string;
  amount: string;
  payTo: string;
  reusable: boolean;
  /** A subscription: paid every this many seconds. Null for a link paid as it is opened. */
  every: number | null;
  /** Whether one can subscribe here now. */
  subscribe: boolean;
  /** Theirs, if they subscribed here. */
  subscription: SubscriptionView | null;
  /** Nothing more can be paid here. */
  done: boolean;
  paid: boolean;
  received: ReceivedView[];
  /** For paying from a wallet in the browser: the network it has to be on. Null if it cannot. */
  wallet: { networkPassphrase: string } | null;
  /** Somebody who pays with a passkey: where they are. Null before they began. */
  payer: {
    account: 'waiting' | 'ready';
    address: string | null;
    balance: string | null;
    /** A payment of theirs to this link that waits: where to approve it. */
    approve: string | null;
    /** What became of the latest payment they were asked for here. */
    last: { status: string; txHash: string | null; error: string | null } | null;
  } | null;
  gift: string | null;
  explorerUrl: string | null;
}

const NAME = /^[a-z][a-z0-9_]{2,19}$/;
const REQUEST_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** A set-up link works for 7 days: a new one before that. */
const SET_UP_DAYS = 6;
const MAX_LINKS = 200;
/** How often a subscription can be paid: every hour (for trying it), day, week, or 30 days. */
export const PERIODS = [3_600, 86_400, 604_800, 2_592_000];
const MAX_SUBSCRIPTIONS = 1_000;
/** When a payment could not be taken: when to try again. */
const RETRY_MS = 15 * 60_000;
const ASSETS_TTL_MS = 60_000;

/**
 * Pay links and checkout, on MuxLedger. A shop makes an account that only it controls, and asks
 * for links: each is paid at the shop's account with the link's own number, so what arrives is in
 * the shop's account at once, and the network says which link it was for. Somebody who pays makes
 * an account of their own with a passkey, or pays from their wallet. This app holds nobody's money
 * and cannot move it: it asks, they approve.
 */
export class Checkout {
  #assets: { at: number; list: AssetInfo[] } | null = null;
  #syncing: Promise<void> | null = null;
  #collecting: Promise<void> | null = null;
  /** Transactions written for wallets to sign, by hash: for which link, and until when. */
  readonly #prepared = new Map<string, { slug: string; until: number }>();

  constructor(
    readonly mux: MuxLedger,
    readonly store: Store,
    readonly config: Config,
    /** Test money, if this demo gives some. */
    readonly gifter: Gifter | null = null,
    /** Payments from wallets in the browser, if this app takes them. */
    readonly wallets: WalletPayments | null = null,
    /** What takes subscriptions' payments, if this app offers subscriptions. */
    readonly collector: Collector | null = null,
  ) {}

  /** What the business is, at MuxLedger. */
  async start(): Promise<{ business: string; pooled: boolean }> {
    const { tenant } = await this.mux.status();
    return { business: tenant.name, pooled: tenant.account !== null };
  }

  // ------------------------------------------------------------------ shops

  async signUp(input: { name: string; password: string; invite: string }): Promise<Shop> {
    const name = input.name.trim().toLowerCase();
    if (this.config.invite !== null && input.invite.trim() !== this.config.invite) {
      throw new Refused(403, 'That is not the invitation code.');
    }
    if (!NAME.test(name)) {
      throw new Refused(400, 'A name has 3 to 20 letters, digits or _, and begins with a letter.');
    }
    if (input.password.length < 8 || input.password.length > 200) {
      throw new Refused(400, 'A password has 8 characters or more.');
    }
    if (this.store.shopCount >= 500) throw new Refused(503, 'This demo is full.');
    const shop = await this.store.addShop(name, await hashPassword(input.password));
    if (!shop) throw new Refused(409, 'A shop has that name already.');
    // If this fails, it is done when they come back: the key makes it one account anyway.
    await this.#own(shop, `shop_${shop.id}`, this.#home()).catch(() => {});
    return shop;
  }

  async signIn(input: { name: string; password: string }): Promise<Shop> {
    const shop = this.store.shopByName(input.name.trim().toLowerCase());
    if (!(await checkPassword(input.password, shop?.password)) || !shop) {
      throw new Refused(401, 'That name and password do not belong together.');
    }
    return shop;
  }

  async shopView(shop: Shop): Promise<ShopView> {
    return explain(async () => {
      const own = await this.#own(shop, `shop_${shop.id}`, this.#home());
      const account = await this.#refresh(own);
      const ready = account.status === 'ready' && account.address !== null;
      const links = this.store.linksOf(shop.id).map((l) => this.#linkView(shop, l));
      const totals = new Map<string, bigint>();
      for (const link of this.store.linksOf(shop.id)) {
        for (const r of link.received) {
          const code = codeOf(r.asset);
          totals.set(code, (totals.get(code) ?? 0n) + BigInt(r.amount));
        }
      }
      return {
        name: shop.name,
        account: {
          status: ready ? 'ready' : 'waiting',
          kind: account.kind,
          address: account.address,
          setUp: ready ? null : await this.#setUpLink(own, this.#home()),
        },
        assets: ready
          ? (await this.#assetList()).map((a) => ({ asset: a.asset, code: codeOf(a.asset) }))
          : [],
        subscriptions: this.collector !== null,
        links: ready ? links : [],
        totals: [...totals].map(([code, amount]) => ({ code, amount: formatAmount(amount) })),
        explorerUrl: this.config.explorerUrl,
      };
    });
  }

  // ------------------------------------------------------------------ links

  async createLink(
    shop: Shop,
    input: { title: string; asset: string; amount: string; reusable: boolean; every?: number },
  ): Promise<LinkView> {
    const every = input.every ?? null;
    if (every !== null && !PERIODS.includes(every)) {
      throw new Refused(400, 'A subscription is paid every hour, day, week or 30 days.');
    }
    if (every !== null && !this.collector) {
      throw new Refused(409, 'Subscriptions are not offered here.');
    }
    const title = input.title.trim().replace(/\s+/g, ' ');
    if (title.length < 1 || title.length > 80) {
      throw new Refused(400, 'Say what it is for, in 80 characters or fewer.');
    }
    const amount = parseAmount(input.amount);
    if (amount === null) throw new Refused(400, 'That is not an amount. For example: 12.50');
    const own = shop.account;
    if (own && !own.address) await explain(() => this.#refresh(own));
    if (!own?.address) throw new Refused(409, 'Make your account first.');
    const asset = (await explain(() => this.#assetList())).find((a) => a.asset === input.asset);
    if (!asset) throw new Refused(400, 'Links cannot ask for that asset.');
    const mine = this.store.linksOf(shop.id);
    if (mine.length >= MAX_LINKS) throw new Refused(409, `A shop has ${MAX_LINKS} links at most.`);
    const taken = new Set(mine.map((l) => BigInt(l.muxedId)));
    if (own.muxedId !== null) taken.add(BigInt(own.muxedId));
    const link: PayLink = {
      slug: newSlug(),
      shopId: shop.id,
      title,
      asset: asset.asset,
      amount: amount.toString(),
      muxedId: newMuxedId(taken).toString(),
      // Anybody may subscribe, and each of them pays it every period.
      reusable: every !== null || input.reusable,
      ...(every !== null && { every }),
      closed: false,
      received: [],
      createdAt: new Date().toISOString(),
    };
    await this.store.addLink(link);
    return this.#linkView(shop, link);
  }

  /** It cannot be paid any more. What arrived stays in the shop's account, and in the list. */
  async closeLink(shop: Shop, slug: string): Promise<void> {
    const link = this.store.link(slug);
    if (!link || link.shopId !== shop.id) throw new Refused(404, 'There is no such link.');
    link.closed = true;
    await this.store.save();
  }

  #linkView(shop: Shop, link: PayLink): LinkView {
    return {
      slug: link.slug,
      url: `${this.config.url}/p/${link.slug}`,
      title: link.title,
      code: codeOf(link.asset),
      amount: formatAmount(link.amount),
      payTo: payAddress(shop.account!.address!, BigInt(link.muxedId)),
      reusable: link.reusable,
      every: link.every ?? null,
      closed: link.closed,
      paid: isPaid(link),
      received: link.received.map((r) => receivedView(link, r)),
      subscribers: this.store.subscriptionsOf(link.slug).map((s) => ({
        id: s.id,
        address: s.address,
        status: s.status,
        nextAt: s.status === 'active' ? s.nextAt : null,
        paid: s.collected.filter((c) => c.txHash !== null).length,
        lastError: s.collected.at(-1)?.error ?? null,
        createdAt: s.createdAt,
      })),
      createdAt: link.createdAt,
    };
  }

  // ------------------------------------------------------------------ the pay page

  /** What anybody who opens the link sees; and, if they began to pay with a passkey, where they are. */
  async page(slug: string, payer: Payer | undefined): Promise<PageView> {
    const { link, shop } = this.#open(slug, { paying: false });
    const asset = (await this.#assetList().catch(() => [])).find((a) => a.asset === link.asset);
    const paid = isPaid(link);
    return {
      slug: link.slug,
      shop: shop.name,
      title: link.title,
      code: codeOf(link.asset),
      amount: formatAmount(link.amount),
      payTo: payAddress(shop.account!.address!, BigInt(link.muxedId)),
      reusable: link.reusable,
      every: link.every ?? null,
      subscribe: link.every !== undefined && this.collector !== null && !link.closed,
      subscription: payer ? subscriptionView(this.store.subscriptionOf(payer.id, link.slug)) : null,
      done: link.closed || (!link.reusable && paid),
      paid,
      received: link.received.map((r) => receivedView(link, r)).reverse(),
      wallet: asset && this.wallets ? { networkPassphrase: this.config.networkPassphrase } : null,
      payer: payer?.account ? await this.#payerView(payer, link) : null,
      gift:
        this.gifter && this.config.gift > 0n && !payer?.gifted
          ? `${formatAmount(this.config.gift)} XLM`
          : null,
      explorerUrl: this.config.explorerUrl,
    };
  }

  async #payerView(payer: Payer, link: PayLink): Promise<NonNullable<PageView['payer']>> {
    return explain(async () => {
      const own = payer.account!;
      const account = await this.#refresh(own);
      if (account.status !== 'ready' || !account.address) {
        return { account: 'waiting', address: null, balance: null, approve: null, last: null };
      }
      const [balances, payments] = await Promise.all([
        this.mux.accounts.balances(own.id),
        this.mux.payments.list({ account_id: own.id, limit: 10 }),
      ]);
      const here = payments.data.filter((p) => payer.waiting?.[p.payment_id]?.slug === link.slug);
      const waiting = here.find((p) => p.status === 'waiting');
      const latest = here[0];
      const balance = balances.find((b) => b.asset === link.asset)?.balance ?? '0';
      return {
        account: 'ready',
        address: account.address,
        balance: `${formatAmount(balance)} ${codeOf(link.asset)}`,
        approve: waiting ? (payer.waiting?.[waiting.payment_id]?.approve ?? null) : null,
        last: latest
          ? { status: latest.status, txHash: latest.tx_hash, error: latest.error }
          : null,
      };
    });
  }

  /**
   * Somebody pays with a passkey. The first time, they are sent to make an account of their own on
   * MuxLedger's signing page; then, on Testnet, they may have test XLM once; then they are asked to
   * approve the payment there. Returns where to send them next.
   */
  async payWithPasskey(
    payer: Payer,
    slug: string,
    requestId: string,
  ): Promise<{ next: 'set_up' | 'approve'; url: string }> {
    if (!REQUEST_ID.test(requestId)) throw new Refused(400, 'Please load the page again.');
    const { link, shop } = this.#open(slug, { paying: true });
    const back = `${this.config.url}/p/${link.slug}`;
    return explain(async () => {
      const own = await this.#own(payer, `payer_${payer.id}`, back);
      const account = await this.#refresh(own);
      if (account.status !== 'ready' || !account.address) {
        return { next: 'set_up', url: await this.#setUpLink(own, back) };
      }
      const amount = BigInt(link.amount);
      const held = BigInt(
        (await this.mux.accounts.balances(own.id)).find((b) => b.asset === link.asset)?.balance ??
          '0',
      );
      if (held < amount) await this.#topUp(payer, account.address, link.asset, amount - held);
      const payment = await this.mux.payments.create(
        own.id,
        {
          asset: link.asset,
          amount,
          destination: payAddress(shop.account!.address!, BigInt(link.muxedId)),
          return_url: back,
        },
        { idempotencyKey: `pay-${payer.id}-${requestId}` },
      );
      const approve = payment.url ?? payer.waiting?.[payment.payment_id]?.approve;
      if (!approve) throw new Refused(409, 'That was asked already. Please load the page again.');
      // The latest 20: enough to say how the last ones went.
      const kept = Object.entries(payer.waiting ?? {}).filter(([id]) => id !== payment.payment_id);
      payer.waiting = Object.fromEntries([
        ...kept.slice(-19),
        [payment.payment_id, { approve, slug: link.slug }],
      ]);
      await this.store.save();
      return { next: 'approve', url: approve };
    });
  }

  /**
   * Somebody pays from a wallet in their browser: the transaction for it to sign, a transfer from
   * their wallet to the link's address.
   */
  async walletPrepare(slug: string, from: string): Promise<{ xdr: string; hash: string }> {
    const { link, shop } = this.#open(slug, { paying: true });
    const wallets = this.wallets;
    const asset = (await explain(() => this.#assetList())).find((a) => a.asset === link.asset);
    if (!wallets || !asset) throw new Refused(409, 'This link cannot be paid from a wallet here.');
    const prepared = await wallet(() =>
      wallets.prepare({
        from,
        assetContract: asset.asset_contract,
        to: payAddress(shop.account!.address!, BigInt(link.muxedId)),
        amount: BigInt(link.amount),
      }),
    );
    const now = Date.now();
    for (const [hash, p] of this.#prepared) if (p.until < now) this.#prepared.delete(hash);
    if (this.#prepared.size >= 1_000)
      throw new Refused(503, 'Too many people are paying. Try again.');
    this.#prepared.set(prepared.hash, { slug: link.slug, until: now + 300_000 });
    return prepared;
  }

  /** Sends what their wallet signed: only a transaction that this app wrote for this link. */
  async walletSubmit(slug: string, signedXdr: string, hash: string): Promise<{ txHash: string }> {
    const prepared = this.#prepared.get(hash);
    if (!prepared || prepared.slug !== slug || prepared.until < Date.now()) {
      throw new Refused(409, 'That payment was not asked for here, or it is too old. Try again.');
    }
    this.#prepared.delete(hash);
    const wallets = this.wallets!;
    const txHash = await wallet(() => wallets.submit(signedXdr, hash));
    // The deposit is seen within seconds anyway; this makes it sooner.
    this.sync().catch(() => {});
    return { txHash };
  }

  /** Test XLM, once, when they hold too little: only on Testnet, and only XLM. */
  async #topUp(payer: Payer, address: string, asset: string, short: bigint): Promise<void> {
    const gifter = this.gifter;
    const enough = asset === 'native' && this.config.gift >= short;
    if (payer.gifted || !gifter || !enough) {
      throw new Refused(
        409,
        `Your account holds less than that. Send ${formatAmount(short)} ${codeOf(asset)} or more to it first.`,
      );
    }
    // Taken before it is sent: two clicks give one gift.
    payer.gifted = true;
    await this.store.save();
    try {
      await gifter.send(address, this.config.gift);
    } catch (error) {
      payer.gifted = false;
      await this.store.save();
      console.error(`test money: ${error instanceof Error ? error.message : error}`);
      throw new Refused(503, 'There is no test money to be had at the moment. Try again later.');
    }
  }

  #open(slug: string, { paying }: { paying: boolean }): { link: PayLink; shop: Shop } {
    const link = SLUG.test(slug) ? this.store.link(slug) : undefined;
    const shop = link ? this.store.shop(link.shopId) : undefined;
    if (!link || !shop?.account?.address) throw new Refused(404, 'There is no such link.');
    if (paying && (link.closed || (!link.reusable && isPaid(link)))) {
      throw new Refused(409, 'This link cannot be paid any more.');
    }
    return { link, shop };
  }

  // ------------------------------------------------------------------ subscriptions

  /**
   * Somebody subscribes with a passkey. As for paying: first their own account, then, on Testnet,
   * test XLM once. Then they are asked, on MuxLedger's signing page, to allow Checkout's key to take
   * the link's amount every period, to this shop only: a rule on their own account, which the
   * network enforces at every payment. Returns where to send them next.
   */
  async subscribe(
    payer: Payer,
    slug: string,
    requestId: string,
  ): Promise<{ next: 'set_up' | 'approve'; url: string }> {
    if (!REQUEST_ID.test(requestId)) throw new Refused(400, 'Please load the page again.');
    const { link, shop } = this.#open(slug, { paying: true });
    const collector = this.collector;
    if (link.every === undefined || !collector) {
      throw new Refused(409, 'This link is not a subscription.');
    }
    const back = `${this.config.url}/p/${link.slug}`;
    const had = this.store.subscriptionOf(payer.id, link.slug);
    if (had?.status === 'active') throw new Refused(409, 'You subscribed here already.');
    if (had?.status === 'waiting' && had.approve) return { next: 'approve', url: had.approve };
    if (this.store.liveSubscriptions.length >= MAX_SUBSCRIPTIONS) {
      throw new Refused(503, 'This demo is full.');
    }
    return explain(async () => {
      const own = await this.#own(payer, `payer_${payer.id}`, back);
      const account = await this.#refresh(own);
      if (account.status !== 'ready' || !account.address) {
        return { next: 'set_up', url: await this.#setUpLink(own, back) };
      }
      if (account.kind !== 'passkey') {
        throw new Refused(409, 'A subscription needs an account made with a passkey.');
      }
      // Enough for the first payment, which is taken as soon as they allowed it.
      const amount = BigInt(link.amount);
      const held = BigInt(
        (await this.mux.accounts.balances(own.id)).find((b) => b.asset === link.asset)?.balance ??
          '0',
      );
      if (held < amount) await this.#topUp(payer, account.address, link.asset, amount - held);
      const allowance = await this.mux.allowances.create(
        own.id,
        {
          asset: link.asset,
          amount,
          per_period: amount,
          period_seconds: link.every!,
          // The shop's account itself: what is taken goes to the link's number at it.
          destination: shop.account!.address!,
          spender: collector.publicKey,
          return_url: back,
        },
        { idempotencyKey: `subscribe-${payer.id}-${requestId}` },
      );
      const known = this.store.subscriptionByAllowance(allowance.allowance_id);
      const approve = allowance.url ?? known?.approve ?? null;
      if (!approve) throw new Refused(409, 'That was asked already. Please load the page again.');
      if (!known) {
        await this.store.addSubscription({
          id: randomUUID(),
          slug: link.slug,
          payerId: payer.id,
          accountId: own.id,
          allowanceId: allowance.allowance_id,
          status: 'waiting',
          approve,
          end: null,
          address: account.address,
          ruleId: null,
          nextAt: null,
          collected: [],
          createdAt: new Date().toISOString(),
        });
      }
      return { next: 'approve', url: approve };
    });
  }

  /**
   * The subscriber ends it: nothing more is taken from now on, and they are sent to take the rule
   * off their account, on the signing page. Returns where.
   */
  async unsubscribe(payer: Payer, slug: string): Promise<{ url: string | null }> {
    const sub = this.store.subscriptionOf(payer.id, slug);
    if (!sub || !['waiting', 'active', 'stopped'].includes(sub.status)) {
      throw new Refused(404, 'You have no subscription here.');
    }
    if (sub.status === 'waiting') {
      sub.status = 'expired';
      sub.approve = null;
      await this.store.save();
      return { url: null };
    }
    sub.status = 'stopped';
    sub.nextAt = null;
    await this.store.save();
    if (sub.ruleId === null) return { url: null };
    return explain(async () => {
      const link = await this.mux.allowances.endLink(
        sub.allowanceId,
        { return_url: `${this.config.url}/p/${slug}` },
        { idempotencyKey: `end-${sub.id}` },
      );
      sub.end = link.url ?? sub.end;
      await this.store.save();
      return { url: sub.end };
    });
  }

  /** The shop stops taking a subscriber's payments. Their allowance stays theirs to end. */
  async stopSubscription(shop: Shop, id: string): Promise<void> {
    const sub = this.store.subscription(id);
    const link = sub ? this.store.link(sub.slug) : undefined;
    if (!sub || link?.shopId !== shop.id) throw new Refused(404, 'There is no such subscriber.');
    if (sub.status === 'active' || sub.status === 'waiting') {
      sub.status = sub.status === 'active' ? 'stopped' : 'expired';
      sub.nextAt = null;
      await this.store.save();
    }
  }

  /** What MuxLedger says of an allowance, kept with its subscription. */
  async #allowance(a: AllowanceState): Promise<void> {
    const sub = this.store.subscriptionByAllowance(a.allowance_id);
    if (!sub) return;
    if (a.status === 'active' && sub.status === 'waiting' && a.rule_id !== null) {
      sub.status = 'active';
      sub.ruleId = a.rule_id;
      sub.approve = null;
      // The first payment at once.
      sub.nextAt = new Date().toISOString();
      await this.store.save();
      this.collect().catch(() => {});
    } else if (a.status === 'ended' && sub.status !== 'ended') {
      sub.status = 'ended';
      sub.nextAt = null;
      sub.end = null;
      await this.store.save();
    } else if (sub.status === 'waiting' && ENDS[a.status]) {
      sub.status = ENDS[a.status]!;
      sub.approve = null;
      await this.store.save();
    }
  }

  /** Takes the payments that are due. One at a time. */
  collect(): Promise<void> {
    this.#collecting ??= this.#collectDue().finally(() => {
      this.#collecting = null;
    });
    return this.#collecting;
  }

  async #collectDue(): Promise<void> {
    const collector = this.collector;
    if (!collector) return;
    const now = Date.now();
    const due = this.store.liveSubscriptions.filter(
      (s) => s.status === 'active' && s.nextAt !== null && Date.parse(s.nextAt) <= now,
    );
    for (const sub of due) {
      try {
        await this.#collectOne(collector, sub);
      } catch (error) {
        // The network, or MuxLedger: nothing was taken, so try again soon.
        console.error(`subscription ${sub.id}: ${error instanceof Error ? error.message : error}`);
        sub.nextAt = new Date(Date.now() + 5 * 60_000).toISOString();
        await this.store.save();
      }
    }
  }

  async #collectOne(collector: Collector, sub: Subscription): Promise<void> {
    const link = this.store.link(sub.slug);
    const shop = link ? this.store.shop(link.shopId) : undefined;
    if (!link?.every || !shop?.account?.address || sub.ruleId === null || !sub.address) return;
    const asset = (await this.#assetList()).find((a) => a.asset === link.asset);
    if (!asset) throw new Error(`the business does not take ${link.asset} any more`);
    const amount = BigInt(link.amount);
    const allowed = await collector.allowed({ account: sub.address, ruleId: sub.ruleId });
    if (allowed === null) {
      // They took the rule off their account.
      sub.status = 'ended';
      sub.nextAt = null;
      await this.store.save();
      return;
    }
    if (allowed.remaining < amount) {
      // The period is not quite over on the network: it counts in 24 parts of it, so one part later it is.
      const part = Math.ceil(link.every / 24) * 1_000 + 5_000;
      sub.nextAt = new Date(Date.now() + Math.min(RETRY_MS, part)).toISOString();
      await this.store.save();
      return;
    }
    const at = new Date().toISOString();
    let entry: Collected;
    try {
      const txHash = await collector.collect({
        account: sub.address,
        ruleId: sub.ruleId,
        token: asset.asset_contract,
        to: payAddress(shop.account.address, BigInt(link.muxedId)),
        amount,
      });
      entry = { at, amount: link.amount, txHash, error: null };
      sub.nextAt = new Date(Date.now() + link.every * 1_000).toISOString();
    } catch (error) {
      if (!(error instanceof CollectError)) throw error;
      entry = { at, amount: link.amount, txHash: null, error: error.message };
      sub.nextAt = new Date(Date.now() + Math.min(RETRY_MS, link.every * 1_000)).toISOString();
    }
    sub.collected = [...sub.collected, entry].slice(-50);
    await this.store.save();
    // It is in the shop's account: seen sooner this way.
    if (entry.txHash) this.sync().catch(() => {});
  }

  // ------------------------------------------------------------------ what arrived

  /** False if it is not from MuxLedger. */
  async webhook(body: string, signature: string | null): Promise<boolean> {
    if (this.config.webhookSecret === null) return false;
    let event: WebhookEvent;
    try {
      event = await verifyWebhook({ body, signature, secret: this.config.webhookSecret });
    } catch (error) {
      if (error instanceof WebhookVerificationError) return false;
      throw error;
    }
    if (this.store.seen(event.id)) return true;
    if (event.type === 'account.ready') {
      const { id, address, muxed_id } = event.data.account;
      const holder = this.store.shopByAccount(id) ?? this.store.payerByAccount(id);
      if (holder?.account) {
        Object.assign(holder.account, { address, muxedId: muxed_id, setUp: null, setUpAt: null });
        await this.store.save();
      }
    } else if (event.type === 'deposit.received') {
      const d = event.data.deposit;
      const shop = this.store.shopByAccount(d.account_id);
      if (shop) {
        await this.#record(shop, {
          id: d.id,
          asset: d.asset,
          amount: d.amount,
          from: d.from,
          toMuxedId: d.to_muxed_id,
          txHash: d.tx_hash,
          at: d.closed_at,
        });
      }
    } else if (event.type.startsWith('allowance.')) {
      const { allowance } = event.data as { allowance?: AllowanceState };
      if (allowance) await this.#allowance(allowance);
    } else if (event.type === 'fees.low') {
      console.warn(`for the staff: the fee account is running out of XLM (${event.id})`);
    }
    await this.store.handled(event.id);
    return true;
  }

  /**
   * Reads what arrived in the accounts of shops with open links, and puts it with its link: for when
   * there is no webhook, or one was missed. One at a time.
   */
  sync(): Promise<void> {
    this.#syncing ??= this.#sync().finally(() => {
      this.#syncing = null;
    });
    return this.#syncing;
  }

  async #sync(): Promise<void> {
    // Subscriptions that wait for their subscribers, or to be ended: in case a webhook was missed.
    const asking = [
      ...this.store.liveSubscriptions.filter((s) => s.status === 'waiting'),
      ...this.store.endingSubscriptions,
    ];
    for (const sub of asking) {
      await this.#allowance(await this.mux.allowances.get(sub.allowanceId)).catch(() => {});
    }
    await this.collect();
    const shops = new Set(this.store.openLinks.map((l) => l.shopId));
    for (const id of shops) {
      const shop = this.store.shop(id);
      if (!shop?.account?.address) continue;
      const deposits = await this.mux.accounts.deposits(shop.account.id, { limit: 50 });
      for (const d of [...deposits.data].reverse()) {
        await this.#record(shop, {
          id: d.deposit_id,
          asset: d.asset,
          amount: d.amount,
          from: d.from,
          toMuxedId: d.to_muxed_id,
          txHash: d.tx_hash,
          at: d.closed_at,
        });
      }
    }
  }

  /** A deposit into a shop's account: with the link whose number it was paid at, once. */
  async #record(shop: Shop, d: Received & { toMuxedId: string | null }): Promise<void> {
    if (d.toMuxedId === null) return;
    const link = this.store.linksOf(shop.id).find((l) => l.muxedId === d.toMuxedId);
    if (!link || link.received.some((r) => r.id === d.id)) return;
    link.received.push({
      id: d.id,
      asset: d.asset,
      amount: d.amount,
      from: d.from,
      txHash: d.txHash,
      at: d.at,
    });
    await this.store.save();
  }

  // ------------------------------------------------------------------ accounts

  #home(): string {
    return `${this.config.url}/`;
  }

  /** Their account at MuxLedger: asked for once, whatever happens. They make it themselves. */
  async #own(holder: { account?: OwnAccount }, ref: string, back: string): Promise<OwnAccount> {
    if (holder.account) return holder.account;
    const made = await this.mux.accounts.create(
      { external_ref: ref, return_url: back },
      { idempotencyKey: `account-${ref}` },
    );
    holder.account = {
      id: made.account.account_id,
      setUp: made.set_up.url,
      setUpAt: made.set_up.url ? new Date().toISOString() : null,
      address: made.account.address,
      muxedId: made.account.muxed_id,
    };
    await this.store.save();
    return holder.account;
  }

  /** As MuxLedger has it now; what we keep of it, brought up to date. */
  async #refresh(own: OwnAccount): Promise<Account> {
    const account = await this.mux.accounts.get(own.id);
    if (account.status === 'ready' && (own.address !== account.address || own.setUp)) {
      own.address = account.address;
      own.muxedId = account.muxed_id;
      own.setUp = null;
      own.setUpAt = null;
      await this.store.save();
    }
    return account;
  }

  /** The link where they make their account: the one they were given, or a new one. */
  async #setUpLink(own: OwnAccount, back: string): Promise<string> {
    const age = own.setUpAt ? Date.now() - Date.parse(own.setUpAt) : Infinity;
    if (own.setUp && age < SET_UP_DAYS * 86_400_000) return own.setUp;
    const day = Math.floor(Date.now() / 86_400_000);
    const link = await this.mux.accounts.setUpLink(
      own.id,
      { return_url: back },
      { idempotencyKey: `set-up-${own.id}-${day}` },
    );
    if (!link.url) throw new Refused(503, 'Please try again tomorrow.');
    own.setUp = link.url;
    own.setUpAt = new Date().toISOString();
    await this.store.save();
    return link.url;
  }

  /**
   * The assets that the business takes, named as accounts, deposits and payments name them:
   * `native`, `USDC:G...`. (The list of assets gives the code, and the issuer apart.)
   */
  async #assetList(): Promise<AssetInfo[]> {
    if (this.#assets && Date.now() - this.#assets.at < ASSETS_TTL_MS) return this.#assets.list;
    const list = (await this.mux.assets.list())
      .filter((a) => a.enabled)
      .map((a) => ({ ...a, asset: a.issuer ? `${a.asset}:${a.issuer}` : 'native' }))
      // XLM first: it is what everybody has on Testnet.
      .sort((a, b) => Number(b.asset === 'native') - Number(a.asset === 'native'));
    this.#assets = { at: Date.now(), list };
    return list;
  }
}

/** A link paid once is paid when that much arrived at it, in its asset, all told. */
export function isPaid(link: PayLink): boolean {
  if (link.reusable) return false;
  const total = link.received
    .filter((r) => r.asset === link.asset)
    .reduce((sum, r) => sum + BigInt(r.amount), 0n);
  return total >= BigInt(link.amount);
}

function receivedView(link: PayLink, r: Received): ReceivedView {
  const counts =
    r.asset === link.asset && (!link.reusable || BigInt(r.amount) >= BigInt(link.amount));
  return {
    code: codeOf(r.asset),
    amount: formatAmount(r.amount),
    counts,
    from: r.from,
    txHash: r.txHash,
    at: r.at,
  };
}

/** What Checkout reads of an allowance at MuxLedger. */
interface AllowanceState {
  allowance_id: string;
  status: string;
  rule_id: number | null;
}

/** How an allowance that never began ends its subscription. */
const ENDS: Record<string, Subscription['status']> = {
  declined: 'declined',
  failed: 'failed',
  expired: 'expired',
  cancelled: 'expired',
};

function subscriptionView(sub: Subscription | undefined): SubscriptionView | null {
  if (!sub) return null;
  return {
    status: sub.status,
    approve: sub.approve,
    end: sub.end,
    ruleId: sub.ruleId,
    nextAt: sub.status === 'active' ? sub.nextAt : null,
    collected: sub.collected.map((c) => ({ ...c, amountShown: formatAmount(c.amount) })).reverse(),
  };
}

/** `native` is XLM; `USDC:G...` is USDC. */
export function codeOf(asset: string): string {
  return asset === 'native' ? 'XLM' : (asset.split(':')[0] ?? asset);
}

const WORDS: Record<string, string> = {
  insufficient_funds: 'Your account holds less than that.',
  invalid_destination: 'That is not an address on Stellar.',
  invalid_amount: 'That is not an amount.',
  asset_not_found: 'That asset is not taken here.',
  asset_disabled: 'That asset cannot be moved at the moment.',
  not_set_up: 'Make your account first.',
  fees_unpaid: 'The network fee cannot be paid at the moment. Please try again later.',
  request_closed: 'That was closed already.',
  idempotency_key_reused: 'Please load the page again.',
  unavailable: 'Accounts cannot be made here at the moment.',
};

/** What the network or the wallet says, in words for people. */
async function wallet<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof WalletError) throw new Refused(409, error.message);
    console.error(`wallet: ${error instanceof Error ? error.message : error}`);
    throw new Refused(503, 'The network cannot be reached at the moment. Please try again.');
  }
}

/** What MuxLedger says, in words for people. */
async function explain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Refused) throw error;
    if (error instanceof MuxLedgerError && error.status < 500 && error.status !== 401) {
      throw new Refused(409, WORDS[error.code] ?? 'That was refused.');
    }
    if (error instanceof MuxLedgerError || error instanceof MuxLedgerConnectionError) {
      console.error(error.message);
      throw new Refused(503, 'Checkout cannot reach MuxLedger at the moment. Please try again.');
    }
    throw error;
  }
}
