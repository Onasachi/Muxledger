import type {
  Account,
  AccountBalance,
  AccountDeposit,
  Allowance,
  AssetInfo,
  Balance,
  CreatedAccount,
  Customer,
  Delivery,
  EndLink,
  Entry,
  FeeAccount,
  IgnoredEvent,
  Link,
  Page,
  PauseState,
  Payment,
  Reconciliation,
  ReconciliationResult,
  Status,
  SuspenseItem,
  Transfer,
  UnlistedToken,
  Withdrawal,
} from './types.js';

export interface MuxLedgerOptions {
  /** e.g. `https://muxledger.internal` */
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  /** Extra tries after a network failure, a timeout, 429 or 5xx. */
  maxRetries?: number;
  fetch?: typeof fetch;
}

/** The API refused the request. */
export class MuxLedgerError extends Error {
  override readonly name = 'MuxLedgerError';
  constructor(
    readonly status: number,
    /** Stable, e.g. `insufficient_funds`. */
    readonly code: string,
    message: string,
    readonly details: unknown,
    readonly requestId: string | null,
  ) {
    super(message);
  }
}

/** No answer. With the same idempotency key, the request can safely be repeated. */
export class MuxLedgerConnectionError extends Error {
  override readonly name = 'MuxLedgerConnectionError';
}

export interface MutationOptions {
  /**
   * Identifies this operation across retries. Derive it from your own data (an order ID)
   * so that it also survives a crash of your process. Random if omitted.
   */
  idempotencyKey?: string;
}

export interface PageOptions {
  /** 1 to 200. */
  limit?: number;
  cursor?: string;
}

type Query = Record<string, string | number | undefined>;

export class MuxLedger {
  readonly #base: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;

  constructor(options: MuxLedgerOptions) {
    // An environment variable that is not set ends up here as undefined, whatever the types say.
    if (!/^https?:\/\/./.test(options.baseUrl ?? '')) {
      throw new TypeError('baseUrl must be set, and begin with https:// (or http://)');
    }
    if (!options.apiKey) throw new TypeError('apiKey must be set');
    this.#base = options.baseUrl.replace(/\/+$/, '');
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#maxRetries = options.maxRetries ?? 3;
    // Some runtimes refuse to have theirs called as a method of something else.
    const call = options.fetch ?? fetch;
    this.#fetch = (input, init) => call(input, init);
  }

  /** Accounts that your customers hold themselves: they make them, and approve every payment. */
  readonly accounts = {
    /**
     * Asks a customer to make an account that only they control. Returns the account, which waits
     * for them, and the link to send them to: it is in this answer only.
     */
    create: (
      params: { external_ref: string; return_url?: string; expires_in?: number },
      options?: MutationOptions,
    ): Promise<CreatedAccount> => this.#mutate('POST', '/v1/accounts', params, options),

    get: (id: string): Promise<Account> => this.#get(`/v1/accounts/${enc(id)}`),

    list: (
      params: PageOptions & { external_ref?: string; kind?: 'passkey' | 'wallet' | 'none' } = {},
    ): Promise<Page<Account>> => this.#get('/v1/accounts', { ...params }),

    /** What it holds, read from the network now. */
    balances: async (id: string): Promise<AccountBalance[]> =>
      (await this.#get<{ data: AccountBalance[] }>(`/v1/accounts/${enc(id)}/balances`)).data,

    /** What arrived in it, newest first. */
    deposits: (id: string, params: PageOptions = {}): Promise<Page<AccountDeposit>> =>
      this.#get(`/v1/accounts/${enc(id)}/deposits`, { ...params }),

    /** A new link to make the account, when the first one expired. */
    setUpLink: (
      id: string,
      params: { return_url?: string; expires_in?: number } = {},
      options?: MutationOptions,
    ): Promise<Link> =>
      this.#mutate('POST', `/v1/accounts/${enc(id)}/set-up-links`, params, options),

    /** A link to add a backup device to a passkey account. */
    deviceLink: (
      id: string,
      params: { return_url?: string; expires_in?: number } = {},
      options?: MutationOptions,
    ): Promise<Link> =>
      this.#mutate('POST', `/v1/accounts/${enc(id)}/device-links`, params, options),
  };

  /** Payments out of accounts that customers hold: they approve or decline each one. */
  readonly payments = {
    /** Asks the customer to approve a payment. The link to send them to is in this answer only. */
    create: (
      accountId: string,
      params: {
        asset: string;
        amount: string | bigint;
        /** G, M, C or W address. */
        destination: string;
        return_url?: string;
        expires_in?: number;
      },
      options?: MutationOptions,
    ): Promise<Payment> =>
      this.#mutate('POST', `/v1/accounts/${enc(accountId)}/payments`, params, options),

    get: (id: string): Promise<Payment> => this.#get(`/v1/payments/${enc(id)}`),

    list: (params: PageOptions & { account_id?: string } = {}): Promise<Page<Payment>> =>
      this.#get('/v1/payments', { ...params }),

    /** Calls off a payment that still waits for the customer. */
    cancel: (id: string, options?: MutationOptions): Promise<Payment> =>
      this.#mutate('POST', `/v1/payments/${enc(id)}/cancel`, undefined, options),

    /** Polls until the customer and the network are done with it, whichever way. */
    waitFor: async (
      id: string,
      options: { timeoutMs?: number; pollMs?: number } = {},
    ): Promise<Payment> => {
      const deadline = Date.now() + (options.timeoutMs ?? 600_000);
      for (;;) {
        const payment = await this.payments.get(id);
        if (payment.status !== 'waiting' && payment.status !== 'submitted') return payment;
        if (Date.now() >= deadline) {
          throw new MuxLedgerConnectionError(`payment ${id} is still ${payment.status}`);
        }
        await sleep(options.pollMs ?? 2_000);
      }
    },
  };

  /**
   * Allowances: what a customer with a passkey account lets your key take, to one address, up to
   * a limit, until they end it. They approve it once; the network enforces it.
   */
  readonly allowances = {
    /** Asks the customer for an allowance. The link to send them to is in this answer only. */
    create: (
      accountId: string,
      params: {
        /** `native`, `CODE:ISSUER`, or the asset contract. */
        asset: string;
        /** The most of one payment, in the asset's smallest unit. */
        amount: string | bigint;
        /** The most in any period; `amount` unless said. */
        per_period?: string | bigint;
        /** 3600 to 31536000. */
        period_seconds: number;
        /** The one address that it pays to: G, M, C or W (M and W count as their base address). */
        destination: string;
        /** The G... public key of your own ed25519 key, which signs what you take. */
        spender: string;
        /** ISO 8601: when it ends by itself. */
        valid_until?: string;
        return_url?: string;
        expires_in?: number;
      },
      options?: MutationOptions,
    ): Promise<Allowance> =>
      this.#mutate('POST', `/v1/accounts/${enc(accountId)}/allowances`, params, options),

    get: (id: string): Promise<Allowance> => this.#get(`/v1/allowances/${enc(id)}`),

    /** The allowances of an account, newest first. */
    list: (accountId: string, params: PageOptions = {}): Promise<Page<Allowance>> =>
      this.#get(`/v1/accounts/${enc(accountId)}/allowances`, { ...params }),

    /** A link for the customer to end an allowance that is active. */
    endLink: (
      id: string,
      params: { return_url?: string; expires_in?: number } = {},
      options?: MutationOptions,
    ): Promise<EndLink> =>
      this.#mutate('POST', `/v1/allowances/${enc(id)}/end-links`, params, options),
  };

  /** Where the network fees of your customers come from, and who pays them. */
  readonly feeAccount = {
    get: (): Promise<FeeAccount> => this.#get('/v1/fee-account'),

    /** `business`: you pay. `customer`: they pay the fees of what they pay out. */
    setPaidBy: (
      paidBy: FeeAccount['paid_by'],
      options?: MutationOptions,
    ): Promise<{ paid_by: FeeAccount['paid_by'] }> =>
      this.#mutate('PATCH', '/v1/fee-account', { paid_by: paidBy }, options),
  };

  readonly customers = {
    /** Creates a customer and returns their deposit address. */
    create: (params: { external_ref: string }, options?: MutationOptions): Promise<Customer> =>
      this.#mutate('POST', '/v1/customers', params, options),

    get: (id: string): Promise<Customer> => this.#get(`/v1/customers/${enc(id)}`),

    list: (
      params: PageOptions & {
        external_ref?: string;
        /** Exactly a reference, address, muxed ID or ID. */
        match?: string;
        /** Part of a reference, or an address, muxed ID or ID. */
        search?: string;
      } = {},
    ): Promise<Page<Customer>> => this.#get('/v1/customers', { ...params }),

    /** Deposits to a disabled customer go to suspense. */
    update: (
      id: string,
      params: { status: Customer['status'] },
      options?: MutationOptions,
    ): Promise<Customer> => this.#mutate('PATCH', `/v1/customers/${enc(id)}`, params, options),

    balances: async (id: string): Promise<Balance[]> =>
      (await this.#get<{ data: Balance[] }>(`/v1/customers/${enc(id)}/balances`)).data,

    entries: (id: string, params: PageOptions & { asset?: string } = {}): Promise<Page<Entry>> =>
      this.#get(`/v1/customers/${enc(id)}/entries`, { ...params }),
  };

  readonly transfers = {
    /** Moves money between customers, instantly and without a fee. */
    create: (
      params: {
        from_customer_id: string;
        to_customer_id: string;
        asset: string;
        amount: string | bigint;
        memo?: string;
      },
      options?: MutationOptions,
    ): Promise<Transfer> => this.#mutate('POST', '/v1/transfers', params, options),

    get: (id: string): Promise<Transfer> => this.#get(`/v1/transfers/${enc(id)}`),
  };

  readonly withdrawals = {
    /** Queues a payout. Follow it with webhooks, or `waitFor`. */
    create: (
      params: {
        customer_id: string;
        asset: string;
        amount: string | bigint;
        /** G, M, C or W address. */
        destination: string;
        fee?: string | bigint;
      },
      options?: MutationOptions,
    ): Promise<Withdrawal> => this.#mutate('POST', '/v1/withdrawals', params, options),

    get: (id: string): Promise<Withdrawal> => this.#get(`/v1/withdrawals/${enc(id)}`),

    list: (
      params: PageOptions & { status?: Withdrawal['status']; customer_id?: string } = {},
    ): Promise<Page<Withdrawal>> => this.#get('/v1/withdrawals', { ...params }),

    /** Polls until the payout is confirmed or failed. */
    waitFor: async (
      id: string,
      options: { timeoutMs?: number; pollMs?: number } = {},
    ): Promise<Withdrawal> => {
      const deadline = Date.now() + (options.timeoutMs ?? 600_000);
      for (;;) {
        const withdrawal = await this.withdrawals.get(id);
        if (withdrawal.status === 'confirmed' || withdrawal.status === 'failed') return withdrawal;
        if (Date.now() >= deadline) {
          throw new MuxLedgerConnectionError(`withdrawal ${id} is still ${withdrawal.status}`);
        }
        await sleep(options.pollMs ?? 2_000);
      }
    },

    pause: (params: { reason: string }, options?: MutationOptions): Promise<PauseState> =>
      this.#mutate('POST', '/v1/withdrawals/pause', params, options),

    /** @param params.since as `status()` says it, so that nothing is started that was stopped since */
    resume: (params: { since: string }, options?: MutationOptions): Promise<PauseState> =>
      this.#mutate('POST', '/v1/withdrawals/resume', params, options),
  };

  readonly suspense = {
    list: (
      params: PageOptions & { status?: 'open' | 'assigned' } = {},
    ): Promise<Page<SuspenseItem>> => this.#get('/v1/suspense', { ...params }),

    assign: (
      id: string,
      params: { customer_id: string },
      options?: MutationOptions,
    ): Promise<SuspenseItem> =>
      this.#mutate('POST', `/v1/suspense/${enc(id)}/assign`, params, options),
  };

  readonly reconciliation = {
    latest: (): Promise<Reconciliation> => this.#get('/v1/reconciliation'),

    history: async (
      params: { limit?: number; only?: 'mismatch' } = {},
    ): Promise<ReconciliationResult[]> =>
      (
        await this.#get<{ data: ReconciliationResult[] }>('/v1/reconciliation/history', {
          ...params,
        })
      ).data,

    run: (options?: MutationOptions): Promise<{ requested: boolean }> =>
      this.#mutate('POST', '/v1/reconciliation/run', undefined, options),
  };

  readonly assets = {
    list: async (): Promise<AssetInfo[]> =>
      (await this.#get<{ data: AssetInfo[] }>('/v1/assets')).data,

    unlisted: async (): Promise<UnlistedToken[]> =>
      (await this.#get<{ data: UnlistedToken[] }>('/v1/unlisted-tokens')).data,

    /** The latest payments in tokens that are not allow-listed. */
    ignored: async (
      params: { limit?: number; tx_hash?: string; token?: string } = {},
    ): Promise<IgnoredEvent[]> =>
      (await this.#get<{ data: IgnoredEvent[] }>('/v1/ignored-events', { ...params })).data,
  };

  readonly webhooks = {
    deliveries: (
      params: PageOptions & { status?: Delivery['status'] } = {},
    ): Promise<Page<Delivery>> => this.#get('/v1/webhooks/deliveries', { ...params }),

    redeliver: (eventId: string, options?: MutationOptions): Promise<{ queued: boolean }> =>
      this.#mutate('POST', `/v1/webhooks/deliveries/${enc(eventId)}/redeliver`, undefined, options),
  };

  status(): Promise<Status> {
    return this.#get('/v1/status');
  }

  /** Iterates over all pages of a list call. */
  async *all<T, P extends PageOptions>(
    list: (params: P) => Promise<Page<T>>,
    params: P,
  ): AsyncGenerator<T> {
    let cursor = params.cursor;
    do {
      const page = await list({ ...params, ...(cursor !== undefined && { cursor }) });
      yield* page.data;
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);
  }

  #get<T>(path: string, query: Query = {}): Promise<T> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, String(value));
    }
    return this.#request('GET', search.size > 0 ? `${path}?${search}` : path, {}, undefined);
  }

  #mutate<T>(
    method: string,
    path: string,
    body: object | undefined,
    options: MutationOptions = {},
  ): Promise<T> {
    // One key for all tries of this call: that is what makes retrying safe.
    const key = options.idempotencyKey ?? crypto.randomUUID();
    const json =
      body === undefined
        ? undefined
        : JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    return this.#request(method, path, { 'idempotency-key': key }, json);
  }

  async #request<T>(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let failure: Error;
      let retryAfterMs = 0;
      try {
        const response = await this.#fetch(this.#base + path, {
          method,
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            ...headers,
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(body !== undefined && { body }),
          signal: AbortSignal.timeout(this.#timeoutMs),
          // Following one would take the key to wherever it leads. (Not every runtime has `error`.)
          redirect: 'manual',
        });
        if (response.ok) return (await response.json()) as T;
        if (response.type === 'opaqueredirect' || Math.floor(response.status / 100) === 3) {
          const to = response.headers.get('location');
          throw new MuxLedgerError(
            response.status,
            'unexpected_redirect',
            `${this.#base} redirects${to ? ` to ${to}` : ''}: is that the right baseUrl?`,
            undefined,
            null,
          );
        }
        failure = await toError(response);
        if (response.status !== 429 && response.status < 500) throw failure;
        retryAfterMs = Number(response.headers.get('retry-after') ?? 0) * 1_000;
      } catch (error) {
        if (error instanceof MuxLedgerError && error.status !== 429 && error.status < 500) {
          throw error;
        }
        failure =
          error instanceof MuxLedgerError
            ? error
            : new MuxLedgerConnectionError(error instanceof Error ? error.message : String(error), {
                cause: error,
              });
      }
      if (attempt >= this.#maxRetries) throw failure;
      const backoff = Math.min(8_000, 250 * 2 ** attempt) * (0.5 + Math.random() / 2);
      await sleep(Math.min(60_000, Math.max(backoff, retryAfterMs || 0)));
    }
  }
}

async function toError(response: Response): Promise<MuxLedgerError> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string; details?: unknown };
    request_id?: string;
  } | null;
  return new MuxLedgerError(
    response.status,
    body?.error?.code ?? 'unknown',
    body?.error?.message ?? `HTTP ${response.status}`,
    body?.error?.details,
    body?.request_id ?? null,
  );
}

const enc = encodeURIComponent;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
