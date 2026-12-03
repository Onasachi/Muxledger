import {
  type AccountDeposit,
  type MuxLedger,
  MuxLedgerConnectionError,
  MuxLedgerError,
  type Payment,
  verifyWebhook,
  type WebhookEvent,
  WebhookVerificationError,
} from '@muxledger/sdk';
import { checkPassword, hashPassword } from './auth.js';
import type { Config } from './config.js';
import type { Gifter } from './gift.js';
import type { Journal } from './journal.js';
import { onBehalfOf } from './muxledger.js';
import type { Store, User } from './store.js';
import { formatAmount, parseAmount } from './units.js';

/** Something that the user is told, in these words. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Activity {
  id: string;
  kind: 'deposit' | 'gift' | 'received' | 'sent';
  /** Its code: XLM, USDC. */
  asset: string;
  /** With a sign. */
  amount: string;
  title: string;
  note: string | null;
  status: 'done' | 'waiting' | 'under way' | 'failed';
  /** While it waits for them: where they approve it. */
  approve: string | null;
  txHash: string | null;
  at: string;
}

export interface Overview {
  name: string;
  account: {
    /** `waiting`: they have not made it yet, on the signing page. */
    status: 'waiting' | 'ready';
    kind: 'passkey' | 'wallet' | null;
    /** The account itself: C... for a passkey account, their wallet's G... */
    address: string | null;
    /** Where they are paid: W... (M... for a wallet), their account with their number at Acme. */
    depositAddress: string | null;
    /** Where they make it, while they have not. */
    setUp: string | null;
  };
  balances: {
    /** As MuxLedger names it, to pay with: `native`, `USDC:G...`. */
    asset: string;
    code: string;
    balance: string;
    /** False: their wallet does not take this asset yet. */
    trustline: boolean | null;
  }[];
  activity: Activity[];
  /** What they may take once, to try things with: `5.00 XLM`. */
  gift: string | null;
  explorerUrl: string | null;
  /** Acme's own address on Testnet: somewhere to send test money to. */
  sampleDestination: string | null;
}

const NAME = /^[a-z][a-z0-9_]{2,19}$/;
const REQUEST_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ADDRESS = /^[GMCW][A-Z2-7]{55}([A-Z2-7]{13})?$/;
/** A set-up link works for 7 days: a new one before that. */
const SET_UP_DAYS = 6;

/**
 * The business: what its app can do, and how that is done with MuxLedger. It holds no money of its
 * users: each of them has an account of their own on Stellar, and approves every payment out of it
 * on MuxLedger's signing page. Acme asks; they decide.
 */
export class Acme {
  constructor(
    readonly mux: MuxLedger,
    readonly store: Store,
    readonly journal: Journal,
    readonly config: Config,
    /** Test money, if this demo gives some. */
    readonly gifter: Gifter | null = null,
  ) {}

  /** What the business is, at MuxLedger. */
  async start(): Promise<{ business: string; pooled: boolean }> {
    const { tenant } = await this.mux.status();
    return { business: tenant.name, pooled: tenant.account !== null };
  }

  // ------------------------------------------------------------------ users

  async signUp(input: { name: string; password: string; invite: string }): Promise<User> {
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
    if (this.store.count >= 1_000) throw new Refused(503, 'This demo is full.');
    const user = await this.store.add(name, await hashPassword(input.password));
    if (!user) throw new Refused(409, 'Somebody has that name already.');
    // If this fails, it is done when they come back: the key makes it one account anyway.
    await this.#account(user).catch(() => {});
    return user;
  }

  async signIn(input: { name: string; password: string }): Promise<User> {
    const user = this.store.byName(input.name.trim().toLowerCase());
    if (!(await checkPassword(input.password, user?.password)) || !user) {
      throw new Refused(401, 'That name and password do not belong together.');
    }
    return user;
  }

  /** Where the signing page sends them back to. */
  #back(): string {
    return `${this.config.url}/`;
  }

  /** Their account at MuxLedger: asked for once, whatever happens. They make it themselves. */
  async #account(user: User): Promise<NonNullable<User['account']>> {
    if (user.account) return user.account;
    const made = await onBehalfOf(user.id, () =>
      this.mux.accounts.create(
        { external_ref: `acme_${user.id}`, return_url: this.#back() },
        { idempotencyKey: `account-${user.id}` },
      ),
    );
    user.account = {
      id: made.account.account_id,
      setUp: made.set_up.url,
      setUpAt: made.set_up.url ? new Date().toISOString() : null,
      address: made.account.address,
    };
    await this.store.save();
    return user.account;
  }

  /** The link where they make their account: the one they were given, or a new one. */
  async #setUpLink(user: User, account: NonNullable<User['account']>): Promise<string> {
    const age = account.setUpAt ? Date.now() - Date.parse(account.setUpAt) : Infinity;
    if (account.setUp && age < SET_UP_DAYS * 86_400_000) return account.setUp;
    const day = Math.floor(Date.now() / 86_400_000);
    const link = await onBehalfOf(user.id, () =>
      this.mux.accounts.setUpLink(
        account.id,
        { return_url: this.#back() },
        { idempotencyKey: `set-up-${user.id}-${day}` },
      ),
    );
    if (!link.url) throw new Refused(503, 'Please try again tomorrow.');
    account.setUp = link.url;
    account.setUpAt = new Date().toISOString();
    await this.store.save();
    return link.url;
  }

  // ------------------------------------------------------------------ looking

  async overview(user: User): Promise<Overview> {
    return explain(async () => {
      const mine = await this.#account(user);
      const account = await onBehalfOf(user.id, () => this.mux.accounts.get(mine.id));
      const common = {
        name: user.name,
        explorerUrl: this.config.explorerUrl,
        sampleDestination: this.gifter?.address ?? null,
      };
      if (account.status !== 'ready' || !account.address) {
        return {
          ...common,
          account: {
            status: 'waiting',
            kind: null,
            address: null,
            depositAddress: null,
            setUp: await this.#setUpLink(user, mine),
          },
          balances: [],
          activity: [],
          gift: null,
        };
      }
      if (
        mine.address !== account.address ||
        mine.depositAddress !== account.deposit_address ||
        mine.setUp
      ) {
        mine.address = account.address;
        mine.depositAddress = account.deposit_address;
        mine.setUp = null;
        mine.setUpAt = null;
        await this.store.save();
      }
      const [balances, deposits, payments] = await onBehalfOf(user.id, () =>
        Promise.all([
          this.mux.accounts.balances(mine.id),
          this.mux.accounts.deposits(mine.id, { limit: 30 }),
          this.mux.payments.list({ account_id: mine.id, limit: 30 }),
        ]),
      );
      await this.#forget(user, payments.data);
      const activity = [
        ...deposits.data.map((d) => this.#arrived(d)),
        ...payments.data.map((p) => this.#paid(user, p)),
      ].sort((a, b) => (a.at < b.at ? 1 : -1));
      return {
        ...common,
        account: {
          status: 'ready',
          kind: account.kind,
          address: account.address,
          depositAddress: account.deposit_address,
          setUp: null,
        },
        balances: balances.map((b) => ({
          asset: b.asset,
          code: codeOf(b.asset),
          balance: formatAmount(b.balance),
          trustline: b.trustline,
        })),
        activity: activity.slice(0, 40),
        gift:
          !user.gifted && this.gifter && this.config.gift > 0n
            ? `${formatAmount(this.config.gift)} XLM`
            : null,
      };
    });
  }

  #arrived(d: AccountDeposit): Activity {
    const gift = this.gifter !== null && d.from === this.gifter.address;
    const from = d.from === null ? undefined : this.store.byAddress(d.from);
    return {
      id: d.deposit_id,
      kind: gift ? 'gift' : from ? 'received' : 'deposit',
      asset: codeOf(d.asset),
      amount: formatAmount(d.amount),
      title: gift ? 'Test money from Acme' : from ? `From ${from.name}` : 'Deposit',
      note: null,
      status: 'done',
      approve: null,
      txHash: d.tx_hash,
      at: d.closed_at,
    };
  }

  #paid(user: User, p: Payment): Activity {
    const to = this.store.byAddress(p.destination);
    const toAcme = this.gifter !== null && p.destination === this.gifter.address;
    const short = `${p.destination.slice(0, 4)}…${p.destination.slice(-4)}`;
    const nothing = 'Nothing left your account.';
    const [status, note]: [Activity['status'], string | null] =
      p.status === 'waiting'
        ? ['waiting', 'Waiting for you to approve it']
        : p.status === 'submitted'
          ? ['under way', 'On its way']
          : p.status === 'confirmed'
            ? ['done', null]
            : p.status === 'declined'
              ? ['failed', `You declined it. ${nothing}`]
              : p.status === 'cancelled'
                ? ['failed', `Called off. ${nothing}`]
                : p.status === 'expired'
                  ? ['failed', `Not approved in time. ${nothing}`]
                  : ['failed', `Not made: ${p.error ?? 'it did not work'}. ${nothing}`];
    return {
      id: p.payment_id,
      kind: 'sent',
      asset: codeOf(p.asset),
      amount: formatAmount(-BigInt(p.amount)),
      title: `To ${to ? to.name : toAcme ? 'Acme' : short}`,
      note,
      status,
      approve: status === 'waiting' ? (user.waiting?.[p.payment_id] ?? null) : null,
      txHash: p.status === 'confirmed' ? p.tx_hash : null,
      at: p.created_at,
    };
  }

  /** Links of payments that wait no more. */
  async #forget(user: User, payments: Payment[]): Promise<void> {
    const waiting = user.waiting ?? {};
    const still = new Set(payments.filter((p) => p.status === 'waiting').map((p) => p.payment_id));
    const left = Object.fromEntries(Object.entries(waiting).filter(([id]) => still.has(id)));
    if (Object.keys(left).length !== Object.keys(waiting).length) {
      user.waiting = left;
      await this.store.save();
    }
  }

  // ------------------------------------------------------------------ moving money

  /**
   * Asks them to pay: to another user, by name, or to any address on Stellar. Nothing moves until
   * they approve it on the signing page, with their passkey or their wallet. Returns where.
   */
  async send(
    user: User,
    input: { to: string; asset: string; amount: string; requestId: string },
  ): Promise<{ approve: string | null }> {
    const amount = this.#amount(input.amount);
    const key = this.#key('payment', user, input.requestId);
    const to = input.to.trim();
    let destination = to;
    if (!ADDRESS.test(to)) {
      const other = this.store.byName(to.toLowerCase());
      if (!other) throw new Refused(404, 'Nobody has that name here.');
      if (other.id === user.id) throw new Refused(400, 'That is you.');
      if (!other.account?.address) {
        throw new Refused(409, `${other.name} has not made their account yet.`);
      }
      // Where they are paid: their account, with their number.
      destination = other.account.depositAddress ?? other.account.address;
    }
    const payment = await explain(async () => {
      const { id } = await this.#account(user);
      return onBehalfOf(user.id, () =>
        this.mux.payments.create(
          id,
          { asset: input.asset, amount, destination, return_url: this.#back() },
          { idempotencyKey: key },
        ),
      );
    });
    if (payment.url) {
      user.waiting = { ...user.waiting, [payment.payment_id]: payment.url };
      await this.store.save();
    }
    this.journal.changed(user.id);
    return { approve: payment.url ?? user.waiting?.[payment.payment_id] ?? null };
  }

  /** Once: test XLM, sent on the network from Acme's own account to theirs. */
  async gift(user: User): Promise<void> {
    const gifter = this.gifter;
    if (user.gifted || !gifter || this.config.gift === 0n) throw new Refused(409, 'You had yours.');
    const address = await explain(async () => {
      const { id } = await this.#account(user);
      return (await onBehalfOf(user.id, () => this.mux.accounts.get(id))).address;
    });
    if (!address) throw new Refused(409, 'Make your account first.');
    // Taken before it is sent: two clicks give one gift.
    user.gifted = true;
    await this.store.save();
    const started = performance.now();
    const line = (status: number | null, response: unknown) =>
      this.journal.add(user.id, {
        kind: 'chain',
        title: `${formatAmount(this.config.gift)} XLM of test money, to your account`,
        status,
        ms: Math.round(performance.now() - started),
        request: { from: gifter.address, to: address, amount: String(this.config.gift) },
        response,
      });
    try {
      const txHash = await gifter.send(address, this.config.gift);
      line(200, { tx_hash: txHash });
    } catch (error) {
      user.gifted = false;
      await this.store.save();
      line(null, error instanceof Error ? error.message : String(error));
      throw new Refused(503, 'There is no test money to be had at the moment. Try again later.');
    }
    this.journal.changed(user.id);
  }

  #amount(text: string): bigint {
    const amount = parseAmount(text);
    if (amount === null || amount <= 0n) {
      throw new Refused(400, 'That is not an amount. For example: 2.50');
    }
    return amount;
  }

  /** The same for the same click, however often it arrives. */
  #key(what: string, user: User, requestId: string): string {
    if (!REQUEST_ID.test(requestId)) throw new Refused(400, 'Please load the page again.');
    return `${what}-${user.id}-${requestId}`;
  }

  // ------------------------------------------------------------------ being told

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
    await this.store.handled(event.id);
    const user = this.store.byAccount(accountOf(event) ?? '');
    if (user) {
      this.journal.add(user.id, {
        kind: 'webhook',
        title: event.type,
        status: null,
        ms: null,
        request: null,
        response: event,
      });
      this.journal.changed(user.id);
    } else if (event.type === 'fees.low') {
      console.warn(`for the staff: Acme's fee account is running out of XLM (${event.id})`);
    }
    return true;
  }
}

/** The account that an event is about. */
function accountOf(event: WebhookEvent): string | null {
  const data = event.data as {
    account?: { id?: string };
    deposit?: { account_id?: string };
    payment?: { account_id?: string };
  };
  return data.account?.id ?? data.deposit?.account_id ?? data.payment?.account_id ?? null;
}

/** `native` is XLM; `USDC:G...` is USDC. */
export function codeOf(asset: string): string {
  return asset === 'native' ? 'XLM' : (asset.split(':')[0] ?? asset);
}

const WORDS: Record<string, string> = {
  insufficient_funds: 'You do not have that much.',
  invalid_destination: 'That is not an address on Stellar.',
  invalid_amount: 'That is not an amount.',
  asset_not_found: 'Acme does not have that asset.',
  asset_disabled: 'That asset cannot be moved at the moment.',
  not_set_up: 'Make your account first.',
  fees_unpaid: 'Acme cannot pay the network fee at the moment. Please try again later.',
  request_closed: 'That was closed already.',
  idempotency_key_reused: 'Please load the page again.',
  unavailable: 'Accounts cannot be made here at the moment.',
  no_pooled_account: 'Acme is set up the old way. Tell Acme.',
};

/** What MuxLedger says, in words for users. */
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
      throw new Refused(503, 'Acme cannot be reached at the moment. Please try again.');
    }
    throw error;
  }
}
