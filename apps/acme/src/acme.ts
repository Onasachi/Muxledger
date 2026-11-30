import {
  type MuxLedger,
  MuxLedgerConnectionError,
  MuxLedgerError,
  verifyWebhook,
  type WebhookEvent,
  WebhookVerificationError,
  type Withdrawal,
} from '@muxledger/sdk';
import { checkPassword, hashPassword } from './auth.js';
import type { Config } from './config.js';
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
  kind: 'deposit' | 'sent' | 'received' | 'gift' | 'payout' | 'other';
  asset: string;
  /** With a sign. */
  amount: string;
  fee: string | null;
  title: string;
  note: string | null;
  status: 'done' | 'under way' | 'failed';
  txHash: string | null;
  at: string;
}

export interface Overview {
  name: string;
  address: string;
  balances: { asset: string; balance: string; held: string; available: string }[];
  activity: Activity[];
  fee: string;
  gift: string[];
  payUrl: string | null;
  explorerUrl: string | null;
  sampleDestination: string | null;
}

const NAME = /^[a-z][a-z0-9_]{2,19}$/;
const REQUEST_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The business: what its app can do, and how that is done with MuxLedger. */
export class Acme {
  /** Who sent or received a transfer does not change. */
  readonly #parties = new Map<string, { from: string; to: string; memo: string | null }>();

  constructor(
    readonly mux: MuxLedger,
    readonly store: Store,
    readonly journal: Journal,
    readonly config: Config,
  ) {}

  /** The business is a customer of its own, too: gifts come from there. */
  async start(): Promise<{ id: string; address: string }> {
    if (this.store.house) return this.store.house;
    const customer = await this.mux.customers.create(
      { external_ref: 'acme_house' },
      { idempotencyKey: 'acme-house' },
    );
    const house = { id: customer.customer_id, address: customer.address_w };
    await this.store.setHouse(house);
    return house;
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
    // If this fails, it is done when they come back: the key makes it one customer anyway.
    await this.#customer(user).catch(() => {});
    return user;
  }

  async signIn(input: { name: string; password: string }): Promise<User> {
    const user = this.store.byName(input.name.trim().toLowerCase());
    if (!(await checkPassword(input.password, user?.password)) || !user) {
      throw new Refused(401, 'That name and password do not belong together.');
    }
    return user;
  }

  /** The user as a customer of this business, with a deposit address. */
  async #customer(user: User): Promise<{ id: string; address: string }> {
    if (user.customer) return user.customer;
    const customer = await onBehalfOf(user.id, () =>
      this.mux.customers.create(
        { external_ref: `acme_${user.id}` },
        { idempotencyKey: `signup-${user.id}` },
      ),
    );
    user.customer = { id: customer.customer_id, address: customer.address_w };
    await this.store.save();
    return user.customer;
  }

  // ------------------------------------------------------------------ looking

  async overview(user: User): Promise<Overview> {
    return explain(async () => {
      const { id, address } = await this.#customer(user);
      const [balances, entries, payouts] = await onBehalfOf(user.id, () =>
        Promise.all([
          this.mux.customers.balances(id),
          this.mux.customers.entries(id, { limit: 40 }),
          this.mux.withdrawals.list({ customer_id: id, limit: 20 }),
        ]),
      );
      const activity: Activity[] = payouts.data.map(payoutActivity);
      for (const entry of entries.data) {
        // (What left the pool and its fee are shown as the payout that they belong to.)
        if (entry.reason === 'withdrawal' || entry.reason === 'fee') continue;
        const common = {
          id: entry.entry_id,
          asset: entry.asset,
          amount: formatAmount(entry.amount),
          fee: null,
          note: null,
          status: 'done' as const,
          at: entry.created_at,
        };
        if (entry.reason === 'transfer' && entry.ref_id) {
          activity.push({
            ...common,
            ...(await this.#transfer(user, id, entry.ref_id)),
            txHash: null,
          });
        } else if (entry.reason === 'deposit' || entry.reason === 'assignment') {
          const txHash = this.store.depositTx(depositKey(id, entry));
          activity.push({ ...common, kind: 'deposit', title: 'Deposit', txHash });
        } else {
          activity.push({ ...common, kind: 'other', title: 'Correction', txHash: null });
        }
      }
      activity.sort((a, b) => (a.at < b.at ? 1 : -1));
      return {
        name: user.name,
        address,
        balances: balances.map((b) => ({
          asset: b.asset,
          balance: formatAmount(b.balance),
          held: formatAmount(b.held),
          available: formatAmount(b.available),
        })),
        activity: activity.slice(0, 40),
        fee: formatAmount(this.config.fee),
        gift: user.gifted
          ? []
          : this.config.gift.map((g) => `${formatAmount(g.amount)} ${g.asset}`),
        payUrl: this.config.payUrl && `${this.config.payUrl}${address}`,
        explorerUrl: this.config.explorerUrl,
        sampleDestination: this.config.sampleDestination,
      };
    });
  }

  async #transfer(
    user: User,
    customerId: string,
    transferId: string,
  ): Promise<Pick<Activity, 'kind' | 'title' | 'note'>> {
    let parties = this.#parties.get(transferId);
    if (!parties) {
      const t = await onBehalfOf(user.id, () => this.mux.transfers.get(transferId));
      parties = { from: t.from_customer_id, to: t.to_customer_id, memo: t.memo };
      if (this.#parties.size > 10_000) this.#parties.clear();
      this.#parties.set(transferId, parties);
    }
    const name = (id: string) =>
      id === this.store.house?.id ? 'Acme' : (this.store.byCustomer(id)?.name ?? 'somebody');
    if (parties.from === customerId) {
      return { kind: 'sent', title: `To ${name(parties.to)}`, note: parties.memo };
    }
    const gift = parties.from === this.store.house?.id;
    return {
      kind: gift ? 'gift' : 'received',
      title: gift ? 'Test money from Acme' : `From ${name(parties.from)}`,
      note: gift ? null : parties.memo,
    };
  }

  // ------------------------------------------------------------------ moving money

  /** To another user: in the books only. */
  async send(
    user: User,
    input: { to: string; asset: string; amount: string; note: string; requestId: string },
  ): Promise<void> {
    const amount = this.#amount(input.amount);
    const key = this.#key('send', user, input.requestId);
    const to = this.store.byName(input.to.trim().toLowerCase());
    if (!to) throw new Refused(404, 'Nobody has that name here.');
    if (to.id === user.id) throw new Refused(400, 'That is you.');
    await explain(async () => {
      const [from, recipient] = [await this.#customer(user), await this.#customer(to)];
      const memo = input.note.trim().slice(0, 64);
      await onBehalfOf(user.id, () =>
        this.mux.transfers.create(
          {
            from_customer_id: from.id,
            to_customer_id: recipient.id,
            asset: input.asset,
            amount,
            ...(memo && { memo }),
          },
          { idempotencyKey: key },
        ),
      );
    });
    this.journal.changed(user.id);
    this.journal.changed(to.id);
  }

  /** To any address on Stellar. Whoever gets here can take the money away, so they are asked again. */
  async withdraw(
    user: User,
    input: {
      asset: string;
      amount: string;
      destination: string;
      password: string;
      requestId: string;
    },
  ): Promise<void> {
    const amount = this.#amount(input.amount);
    const key = this.#key('payout', user, input.requestId);
    if (!/^[GMCW][A-Z2-7]{55,68}$/.test(input.destination.trim())) {
      throw new Refused(400, 'That is not an address on Stellar. They begin with G, M, C or W.');
    }
    if (!(await checkPassword(input.password, user.password))) {
      throw new Refused(403, 'That is not your password.');
    }
    await explain(async () => {
      const { id } = await this.#customer(user);
      await onBehalfOf(user.id, () =>
        this.mux.withdrawals.create(
          {
            customer_id: id,
            asset: input.asset,
            amount,
            destination: input.destination.trim(),
            ...(this.config.fee > 0n && { fee: this.config.fee }),
          },
          { idempotencyKey: key },
        ),
      );
    });
    this.journal.changed(user.id);
  }

  /** Once, from the business's own money, if there is some left. */
  async gift(user: User): Promise<void> {
    const house = this.store.house;
    if (user.gifted || this.config.gift.length === 0 || !house) {
      throw new Refused(409, 'You had yours.');
    }
    await explain(async () => {
      const { id } = await this.#customer(user);
      const funds = await this.mux.customers.balances(house.id);
      const given = this.config.gift.filter(
        (g) => BigInt(funds.find((b) => b.asset === g.asset)?.available ?? 0) >= g.amount,
      );
      if (given.length === 0) throw new Refused(503, 'There is no test money left. Tell Acme.');
      for (const { asset, amount } of given) {
        await onBehalfOf(user.id, () =>
          this.mux.transfers.create(
            { from_customer_id: house.id, to_customer_id: id, asset, amount },
            { idempotencyKey: `gift-${user.id}-${asset}` },
          ),
        );
      }
      user.gifted = true;
      await this.store.save();
    });
    this.journal.changed(user.id);
  }

  #amount(text: string): bigint {
    const amount = parseAmount(text);
    if (amount === null) throw new Refused(400, 'That is not an amount. For example: 2.50');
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
    const customerId = 'customer_id' in event.data ? event.data.customer_id : null;
    const user = customerId ? this.store.byCustomer(customerId) : undefined;
    await this.store.handled(
      event.id,
      event.type === 'deposit.credited'
        ? {
            key: depositKey(event.data.customer_id, event.data),
            txHash: event.data.tx_hash,
          }
        : undefined,
    );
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
    } else if (!event.type.startsWith('deposit.') && !event.type.startsWith('withdrawal.')) {
      console.warn(`for the staff: ${event.type} ${event.id}`);
    }
    return true;
  }
}

/** An entry in the books does not say which transaction it was; the webhook does. */
const depositKey = (
  customerId: string,
  of: { asset: string; amount: string; ledger: number | null },
) => `${customerId} ${of.asset} ${of.amount} ${of.ledger}`;

const REASONS: Record<string, string> = {
  destination_not_found: 'nobody is at that address yet',
  destination_no_trustline: 'that account does not accept this asset yet',
  destination_requires_memo: 'that account asks for a memo: use its M… address',
  destination_limit: 'that account cannot hold this much',
  not_authorized: 'the issuer of the asset does not allow it',
  transfer_limit_exceeded: 'it is more than can be paid at once',
  window_limit_exceeded: 'too much was paid out today: try again tomorrow',
  destination_not_allowed: 'that address is not allowed',
};

function payoutActivity(w: Withdrawal): Activity {
  const short = `${w.destination.slice(0, 4)}…${w.destination.slice(-4)}`;
  const failed = w.status === 'failed';
  return {
    id: w.withdrawal_id,
    kind: 'payout',
    asset: w.asset,
    amount: formatAmount(-BigInt(w.amount)),
    fee: BigInt(w.fee) > 0n && !failed ? formatAmount(w.fee) : null,
    title: `Withdrawn to ${short}`,
    note: failed
      ? `Not made: ${REASONS[w.error?.code ?? ''] ?? 'it did not work'}. The money is yours again.`
      : w.status === 'confirmed'
        ? null
        : w.status === 'submitted'
          ? 'On its way'
          : 'Being checked',
    status: failed ? 'failed' : w.status === 'confirmed' ? 'done' : 'under way',
    txHash: w.status === 'confirmed' ? w.tx_hash : null,
    at: w.created_at,
  };
}

const WORDS: Record<string, string> = {
  insufficient_funds: 'You do not have that much.',
  withdrawals_paused: 'Payouts are stopped at the moment. Please try again later.',
  books_mismatch: 'Payouts are stopped at the moment. Please try again later.',
  books_short: 'Payouts are stopped at the moment. Please try again later.',
  use_internal_transfer: 'That address is at Acme: use Send.',
  invalid_destination: 'That is not an address on Stellar.',
  asset_not_found: 'Acme does not have that asset.',
  asset_disabled: 'That asset cannot be moved at the moment.',
  customer_disabled: 'This account is closed.',
  idempotency_key_reused: 'Please load the page again.',
};

/** What MuxLedger says, in words for users. */
async function explain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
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
