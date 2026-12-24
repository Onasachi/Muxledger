import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';

/** Where somebody's own account at MuxLedger is: they make it, and only they can move what is in it. */
export interface OwnAccount {
  /** MuxLedger's ID of it, as soon as it was asked for. */
  id: string;
  /** The link where they make it, and when it was given, while they have not. */
  setUp: string | null;
  setUpAt: string | null;
  /** Once it is made: `C...` (passkey) or `G...` (their wallet). */
  address: string | null;
  /** Their number at this business: no link may have it. */
  muxedId: string | null;
}

/** A shop, or anybody who is paid through links: a freelancer, a club, a stall. */
export interface Shop {
  id: string;
  name: string;
  /** Never the password itself. */
  password: string;
  account?: OwnAccount;
  createdAt: string;
}

/** What arrived at a link's address. */
export interface Received {
  /** MuxLedger's ID of the deposit. */
  id: string;
  /** As MuxLedger names it: `native`, `USDC:G...`. */
  asset: string;
  /** In the smallest unit. */
  amount: string;
  /** Who sent it, if the network says. */
  from: string | null;
  txHash: string;
  at: string;
}

/** A link to pay a shop a set amount, once or as often as anybody likes. */
export interface PayLink {
  /** In its URL: /p/<slug>. */
  slug: string;
  shopId: string;
  title: string;
  /** Of an asset that the business takes: `native`, `USDC:G...`. */
  asset: string;
  /** In the smallest unit. */
  amount: string;
  /** Paid at the shop's account with this number. A u64, as a string. */
  muxedId: string;
  /** False: paid once, then it is done. True: as often as anybody pays it, like a price tag. */
  reusable: boolean;
  /**
   * A subscription: paid every this many seconds, by whoever subscribes, out of their own account,
   * within what they allowed. Unset for a link that is paid as it is opened.
   */
  every?: number;
  /** No longer to be paid; what was paid stays. */
  closed: boolean;
  received: Received[];
  createdAt: string;
}

/**
 * Somebody who pays with a passkey, known by a cookie in their browser: the account they made is
 * theirs, so they can come back to it. Nothing about them is asked for.
 */
export interface Payer {
  id: string;
  account?: OwnAccount;
  /** Whether they had their test XLM. */
  gifted?: boolean;
  /** Payments that wait for them to approve, by ID: the link to approve, and the pay link. */
  waiting?: Record<string, { approve: string; slug: string }>;
  createdAt: string;
}

/** One payment of a subscription, or a try at one. */
export interface Collected {
  at: string;
  /** In the smallest unit. */
  amount: string;
  txHash: string | null;
  /** Why it was not taken, in words for people. */
  error: string | null;
}

/**
 * Somebody subscribed to a link: they allowed Checkout's key, on their own account, to take the
 * link's amount every period, to the shop only. The allowance is on the network; this is what
 * Checkout keeps of it.
 */
export interface Subscription {
  id: string;
  slug: string;
  payerId: string;
  /** MuxLedger's IDs: the subscriber's account, and the allowance on it. */
  accountId: string;
  allowanceId: string;
  /**
   * waiting: for them to approve it; active: taken every period; stopped: no more is taken (they
   * asked to end it, or the shop stopped it); ended: the allowance is gone from their account;
   * declined, failed, expired: it never began.
   */
  status: 'waiting' | 'active' | 'stopped' | 'ended' | 'declined' | 'failed' | 'expired';
  /** Where they approve it, while it waits; where they end it, once they asked. */
  approve: string | null;
  end: string | null;
  /** Their account, and the rule on it that allows this. Once it is active. */
  address: string | null;
  ruleId: number | null;
  /** When the next payment is due. */
  nextAt: string | null;
  collected: Collected[];
  createdAt: string;
}

interface Data {
  shops: Shop[];
  links: PayLink[];
  payers: Payer[];
  subscriptions: Subscription[];
  /** Webhooks that were handled. */
  seen: string[];
}

/**
 * A file, because this is a demo for Testnet. It holds no money and no balances: every account is
 * its holder's own, and MuxLedger is asked what arrived in it.
 */
export class Store {
  readonly #file: string;
  readonly #data: Data;
  #dirty = false;
  #writing: Promise<void> | null = null;

  constructor(file: string) {
    this.#file = file;
    this.#data = {
      shops: [],
      links: [],
      payers: [],
      subscriptions: [],
      seen: [],
      ...(existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Partial<Data>) : {}),
    };
  }

  // ------------------------------------------------------------------ shops

  get shopCount(): number {
    return this.#data.shops.length;
  }

  shop(id: string): Shop | undefined {
    return this.#data.shops.find((s) => s.id === id);
  }

  shopByName(name: string): Shop | undefined {
    return this.#data.shops.find((s) => s.name === name);
  }

  shopByAccount(accountId: string): Shop | undefined {
    return this.#data.shops.find((s) => s.account?.id === accountId);
  }

  /** Null if a shop has that name already. */
  async addShop(name: string, password: string): Promise<Shop | null> {
    if (this.shopByName(name)) return null;
    const shop: Shop = { id: randomUUID(), name, password, createdAt: new Date().toISOString() };
    this.#data.shops.push(shop);
    await this.save();
    return shop;
  }

  // ------------------------------------------------------------------ links

  link(slug: string): PayLink | undefined {
    return this.#data.links.find((l) => l.slug === slug);
  }

  /** Newest first. */
  linksOf(shopId: string): PayLink[] {
    return this.#data.links.filter((l) => l.shopId === shopId).reverse();
  }

  /** Links that may still be paid, of shops whose accounts are made. */
  get openLinks(): PayLink[] {
    return this.#data.links.filter((l) => !l.closed);
  }

  async addLink(link: PayLink): Promise<void> {
    if (this.link(link.slug)) throw new Error('a link with that name exists already');
    this.#data.links.push(link);
    await this.save();
  }

  // ------------------------------------------------------------------ payers

  payer(id: string): Payer | undefined {
    return this.#data.payers.find((p) => p.id === id);
  }

  payerByAccount(accountId: string): Payer | undefined {
    return this.#data.payers.find((p) => p.account?.id === accountId);
  }

  get payerCount(): number {
    return this.#data.payers.length;
  }

  async addPayer(): Promise<Payer> {
    const payer: Payer = { id: randomUUID(), createdAt: new Date().toISOString() };
    this.#data.payers.push(payer);
    await this.save();
    return payer;
  }

  // ------------------------------------------------------------------ subscriptions

  subscription(id: string): Subscription | undefined {
    return this.#data.subscriptions.find((s) => s.id === id);
  }

  subscriptionByAllowance(allowanceId: string): Subscription | undefined {
    return this.#data.subscriptions.find((s) => s.allowanceId === allowanceId);
  }

  /** Newest first. */
  subscriptionsOf(slug: string): Subscription[] {
    return this.#data.subscriptions.filter((s) => s.slug === slug).reverse();
  }

  /** What one payer has of one link: the newest. */
  subscriptionOf(payerId: string, slug: string): Subscription | undefined {
    return this.subscriptionsOf(slug).find((s) => s.payerId === payerId);
  }

  /** What may still be taken from, or may begin. */
  get liveSubscriptions(): Subscription[] {
    return this.#data.subscriptions.filter((s) => s.status === 'waiting' || s.status === 'active');
  }

  /** Stopped, and their subscribers sent to take the allowance off their accounts. */
  get endingSubscriptions(): Subscription[] {
    return this.#data.subscriptions.filter((s) => s.status === 'stopped' && s.end !== null);
  }

  async addSubscription(subscription: Subscription): Promise<void> {
    this.#data.subscriptions.push(subscription);
    await this.save();
  }

  // ------------------------------------------------------------------ webhooks

  seen(eventId: string): boolean {
    return this.#data.seen.includes(eventId);
  }

  async handled(eventId: string): Promise<void> {
    this.#data.seen = [...this.#data.seen, eventId].slice(-5_000);
    await this.save();
  }

  /** Resolves when what is there now is on disk. One write at a time, and never half of one. */
  async save(): Promise<void> {
    this.#dirty = true;
    while (this.#dirty) {
      if (this.#writing) {
        await this.#writing;
        continue;
      }
      this.#dirty = false;
      this.#writing = this.#write().finally(() => {
        this.#writing = null;
      });
      await this.#writing;
    }
    if (this.#writing) await this.#writing;
  }

  async #write(): Promise<void> {
    const next = `${this.#file}.next`;
    const file = await open(next, 'w', 0o600);
    try {
      await file.writeFile(JSON.stringify(this.#data, null, 1));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(next, this.#file);
  }
}
