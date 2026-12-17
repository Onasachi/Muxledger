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
import type { Config } from './config.js';
import type { Gifter } from './gift.js';
import { newMuxedId, newSlug, payAddress, SLUG } from './links.js';
import type { OwnAccount, Payer, PayLink, Received, Shop, Store } from './store.js';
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
  closed: boolean;
  /** For a link paid once: whether that much arrived, in its asset. */
  paid: boolean;
  received: ReceivedView[];
  createdAt: string;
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
        links: ready ? links : [],
        totals: [...totals].map(([code, amount]) => ({ code, amount: formatAmount(amount) })),
        explorerUrl: this.config.explorerUrl,
      };
    });
  }

  // ------------------------------------------------------------------ links

  async createLink(
    shop: Shop,
    input: { title: string; asset: string; amount: string; reusable: boolean },
  ): Promise<LinkView> {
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
      reusable: input.reusable,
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
      closed: link.closed,
      paid: isPaid(link),
      received: link.received.map((r) => receivedView(link, r)),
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
