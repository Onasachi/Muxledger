import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WebhookEvent } from '@muxledger/sdk';
import {
  Account,
  encodeMuxedContractAddress,
  Keypair,
  MuxedAccount,
  StrKey,
} from '@stellar/stellar-sdk';

/** The issuer of the fake USDC. */
export const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const USDC = `USDC:${USDC_ISSUER}`;
const ASSETS = ['native', USDC];

interface FakeAccount {
  id: string;
  ref: string;
  muxedId: bigint;
  kind: 'passkey' | 'wallet' | null;
  address: string | null;
  setUpAt: string | null;
  createdAt: string;
  balances: Map<string, bigint>;
  deposits: Record<string, unknown>[];
}

export interface FakePayment {
  payment_id: string;
  account_id: string;
  external_ref: string;
  asset: string;
  asset_contract: string;
  amount: string;
  destination: string;
  status: string;
  url: string | null;
  return_url: string | null;
  tx_hash: string | null;
  error: string | null;
  network_fee: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface FakeAllowance {
  allowance_id: string;
  account_id: string;
  status: string;
  url: string | null;
  asset: string;
  amount: string;
  per_period: string;
  period_seconds: number;
  destination: string;
  spender: string;
  valid_until: string | null;
  rule_id: number | null;
  tx_hash: string | null;
  created_at: string;
}

/**
 * As much of MuxLedger's API as this app uses, for a business whose customers hold their own
 * accounts, with the same rules about keys, and about links: in the first answer only.
 */
export class FakeMuxLedger {
  readonly secret = `whsec_${Buffer.alloc(32, 7).toString('base64url')}`;
  readonly apiKey = 'mxl_the_key_of_acme';
  readonly accounts = new Map<string, FakeAccount>();
  readonly payments: FakePayment[] = [];
  readonly allowances: FakeAllowance[] = [];
  /** What was asked, with its idempotency key. */
  readonly calls: { method: string; path: string; key: string | null; body: unknown }[] = [];
  down = false;
  /** Whether the business has a pooled account, as the status says. */
  pooled = false;
  url = '';
  readonly #answers = new Map<string, { status: number; body: unknown }>();
  readonly #server: Server;
  #clock = Date.parse('2026-12-01T10:00:00Z');
  #next = 1n;

  constructor() {
    this.#server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString();
      const url = new URL(request.url!, 'http://fake');
      const key = (request.headers['idempotency-key'] as string | undefined) ?? null;
      const answer = (status: number, body: unknown) =>
        response
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(body));
      const body = text ? (JSON.parse(text) as Record<string, string>) : {};
      this.calls.push({ method: request.method!, path: url.pathname, key, body });
      if (this.down) return answer(503, {});
      if (request.headers.authorization !== `Bearer ${this.apiKey}`) {
        return answer(401, { error: { code: 'unauthorized', message: 'no' } });
      }
      const keyed = key === null ? null : `${url.pathname} ${key}`;
      const before = keyed === null ? undefined : this.#answers.get(keyed);
      if (before) return answer(before.status, before.body);
      const result = this.#handle(request.method!, url, body);
      // Repeated, an answer has no link: it was in the first one.
      if (keyed !== null && result.status < 400) {
        this.#answers.set(keyed, { status: result.status, body: withoutLinks(result.body) });
      }
      answer(result.status, result.body);
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  byRef(ref: string): FakeAccount {
    return [...this.accounts.values()].find((a) => a.ref === ref)!;
  }

  #now(): string {
    this.#clock += 1_000;
    return new Date(this.#clock).toISOString();
  }

  #present(a: FakeAccount) {
    return {
      account_id: a.id,
      external_ref: a.ref,
      status: a.kind === null ? 'waiting_for_customer' : 'ready',
      kind: a.kind,
      address: a.address,
      deposit_address: a.address === null ? null : numbered(a.address, a.muxedId),
      muxed_id: String(a.muxedId),
      set_up_at: a.setUpAt,
      created_at: a.createdAt,
    };
  }

  #link(a: FakeAccount, returnUrl: string | null) {
    return {
      request_id: randomUUID(),
      kind: 'set_up',
      account_id: a.id,
      status: 'waiting',
      url: `https://sign.test/s/${randomBytes(32).toString('base64url')}`,
      return_url: returnUrl,
      expires_at: new Date(this.#clock + 7 * 86_400_000).toISOString(),
      created_at: this.#now(),
    };
  }

  #handle(
    method: string,
    url: URL,
    body: Record<string, string>,
  ): { status: number; body: unknown } {
    const refuse = (status: number, code: string) => ({
      status,
      body: { error: { code, message: code } },
    });
    const [, , kind, id, sub] = url.pathname.split('/');
    if (kind === 'status') {
      return {
        status: 200,
        body: {
          tenant: {
            tenant_id: 't1',
            name: 'Acme',
            account: this.pooled ? StrKey.encodeContract(Buffer.alloc(32, 9)) : null,
          },
        },
      };
    }
    if (kind === 'assets' && method === 'GET') {
      const zero = { customers: '0', suspense: '0', fees: '0', held: '0', pool: '0' };
      return {
        status: 200,
        body: {
          // As the API gives them: the code, and the issuer apart.
          data: ASSETS.map((asset, i) => ({
            asset_id: `a${i}`,
            asset: asset === 'native' ? 'XLM' : asset.split(':')[0],
            asset_contract: `C${asset.slice(0, 4).toUpperCase().padEnd(55, 'A')}`,
            issuer: asset === 'native' ? null : USDC_ISSUER,
            decimals: 7,
            enabled: true,
            totals: zero,
          })),
        },
      };
    }
    if (kind === 'accounts' && method === 'POST' && !id) {
      const ref = body['external_ref']!;
      if (this.byRef(ref)) return refuse(409, 'account_exists');
      const account: FakeAccount = {
        id: randomUUID(),
        ref,
        muxedId: this.#next++ * 1_000_000_000n + 42n,
        kind: null,
        address: null,
        setUpAt: null,
        createdAt: this.#now(),
        balances: new Map(),
        deposits: [],
      };
      this.accounts.set(account.id, account);
      return {
        status: 201,
        body: {
          account: this.#present(account),
          set_up: this.#link(account, body['return_url'] ?? null),
        },
      };
    }
    const account = id ? this.accounts.get(id) : undefined;
    if (kind === 'accounts' && !account) return refuse(404, 'account_not_found');
    if (kind === 'accounts' && account && method === 'GET' && !sub) {
      return { status: 200, body: this.#present(account) };
    }
    if (kind === 'accounts' && account && sub === 'balances') {
      return {
        status: 200,
        body: {
          data: ASSETS.map((asset) => ({
            asset,
            asset_contract: `C${asset.slice(0, 4).toUpperCase().padEnd(55, 'A')}`,
            issuer: asset === 'native' ? null : USDC_ISSUER,
            decimals: 7,
            balance: String(account.balances.get(asset) ?? 0n),
            trustline: account.kind === 'wallet' && asset !== 'native' ? true : null,
          })),
        },
      };
    }
    if (kind === 'accounts' && account && sub === 'deposits') {
      return { status: 200, body: { data: account.deposits, next_cursor: null } };
    }
    if (kind === 'accounts' && account && sub === 'set-up-links') {
      if (account.kind !== null) return refuse(409, 'already_set_up');
      return { status: 201, body: this.#link(account, body['return_url'] ?? null) };
    }
    if (kind === 'accounts' && account && sub === 'payments' && method === 'POST') {
      if (account.kind === null) return refuse(409, 'not_set_up');
      if (!ASSETS.includes(body['asset']!)) return refuse(404, 'asset_not_found');
      if (!/^[GMCW][A-Z2-7]{55}/.test(body['destination'] ?? '')) {
        return refuse(400, 'invalid_destination');
      }
      const at = this.#now();
      const payment: FakePayment = {
        payment_id: randomUUID(),
        account_id: account.id,
        external_ref: account.ref,
        asset: body['asset']!,
        asset_contract: `C${body['asset']!.slice(0, 4).toUpperCase().padEnd(55, 'A')}`,
        amount: body['amount']!,
        destination: body['destination']!,
        status: 'waiting',
        url: `https://sign.test/s/${randomBytes(32).toString('base64url')}`,
        return_url: body['return_url'] ?? null,
        tx_hash: null,
        error: null,
        network_fee: null,
        expires_at: new Date(this.#clock + 3_600_000).toISOString(),
        created_at: at,
        updated_at: at,
      };
      this.payments.unshift(payment);
      return { status: 201, body: payment };
    }
    if (kind === 'accounts' && account && sub === 'allowances' && method === 'POST') {
      if (account.kind === null) return refuse(409, 'not_set_up');
      if (account.kind === 'wallet') return refuse(400, 'invalid_request');
      if (!ASSETS.includes(body['asset']!)) return refuse(404, 'asset_not_found');
      const allowance: FakeAllowance = {
        allowance_id: randomUUID(),
        account_id: account.id,
        status: 'waiting',
        url: `https://sign.test/s/${randomBytes(32).toString('base64url')}`,
        asset: body['asset']!,
        amount: String(body['amount']),
        per_period: String(body['per_period'] ?? body['amount']),
        period_seconds: Number(body['period_seconds']),
        destination: body['destination']!,
        spender: body['spender']!,
        valid_until: body['valid_until'] ?? null,
        rule_id: null,
        tx_hash: null,
        created_at: this.#now(),
      };
      this.allowances.unshift(allowance);
      return { status: 201, body: allowance };
    }
    if (kind === 'accounts' && account && sub === 'allowances' && method === 'GET') {
      const data = this.allowances.filter((a) => a.account_id === account.id);
      return { status: 200, body: { data: data.map((a) => ({ ...a, url: null })) } };
    }
    if (kind === 'allowances' && id) {
      const found = this.allowances.find((a) => a.allowance_id === id);
      if (!found) return refuse(404, 'not_found');
      if (method === 'GET') return { status: 200, body: { ...found, url: null } };
      if (sub === 'end-links' && method === 'POST') {
        if (found.status !== 'active') return refuse(409, 'request_closed');
        return {
          status: 201,
          body: { ...found, url: `https://sign.test/s/${randomBytes(32).toString('base64url')}` },
        };
      }
    }
    if (kind === 'payments' && method === 'GET') {
      if (id) {
        const found = this.payments.find((p) => p.payment_id === id);
        return found ? { status: 200, body: { ...found, url: null } } : refuse(404, 'not_found');
      }
      const of = url.searchParams.get('account_id');
      return {
        status: 200,
        body: {
          data: this.payments.filter((p) => p.account_id === of).map((p) => ({ ...p, url: null })),
          next_cursor: null,
        },
      };
    }
    return refuse(404, 'not_found');
  }

  /** The customer made their account on the signing page. Returns what the business is told. */
  makeAccount(ref: string, kind: 'passkey' | 'wallet' = 'passkey'): WebhookEvent {
    const account = this.byRef(ref);
    account.kind = kind;
    account.address =
      kind === 'passkey' ? StrKey.encodeContract(randomBytes(32)) : Keypair.random().publicKey();
    account.setUpAt = this.#now();
    return this.#event('account.ready', { account: this.#hooked(account) });
  }

  /** Somebody paid a customer's account: at its address, or at the one they are given. */
  deposit(
    ref: string,
    asset: string,
    amount: bigint,
    options: {
      from?: string | null;
      toTheirAddress?: boolean;
      /** Paid at the account with this number: a W... address that is not theirs. */
      toMuxedId?: bigint;
      txHash?: string;
    } = {},
  ): WebhookEvent {
    const account = this.byRef(ref);
    account.balances.set(asset, (account.balances.get(asset) ?? 0n) + amount);
    const deposit = {
      deposit_id: randomUUID(),
      account_id: account.id,
      asset,
      asset_contract: `C${asset.slice(0, 4).toUpperCase().padEnd(55, 'A')}`,
      amount: String(amount),
      from: options.from === undefined ? Keypair.random().publicKey() : options.from,
      to_muxed_id:
        options.toMuxedId !== undefined
          ? String(options.toMuxedId)
          : options.toTheirAddress
            ? String(account.muxedId)
            : null,
      tx_hash: options.txHash ?? randomBytes(32).toString('hex'),
      ledger: 77,
      closed_at: this.#now(),
    };
    account.deposits.unshift(deposit);
    return this.#event('deposit.received', {
      deposit: {
        id: deposit.deposit_id,
        external_ref: ref,
        address: account.address,
        ...deposit,
      },
    });
  }

  /** How a payment ends, on the signing page and the network. Returns what the business is told. */
  settle(payment: FakePayment, outcome: 'confirmed' | 'declined' | 'failed'): WebhookEvent {
    const account = this.accounts.get(payment.account_id)!;
    payment.status = outcome;
    payment.updated_at = this.#now();
    if (outcome === 'confirmed') {
      payment.tx_hash = 'cd'.repeat(32);
      const left = (account.balances.get(payment.asset) ?? 0n) - BigInt(payment.amount);
      account.balances.set(payment.asset, left);
    }
    if (outcome === 'failed') payment.error = 'the account does not hold that much';
    return this.#event(`payment.${outcome}`, {
      payment: {
        id: payment.payment_id,
        account_id: payment.account_id,
        external_ref: payment.external_ref,
        asset: payment.asset,
        amount: payment.amount,
        destination: payment.destination,
        status: payment.status,
        tx_hash: payment.tx_hash,
        error: payment.error,
        network_fee: payment.network_fee,
      },
    });
  }

  /** How an allowance goes, on the signing page and the network. Returns what the business is told. */
  allow(
    allowance: FakeAllowance,
    outcome: 'active' | 'ended' | 'declined' | 'failed',
    ruleId = 1,
  ): WebhookEvent {
    allowance.status = outcome;
    if (outcome === 'active') {
      allowance.rule_id = ruleId;
      allowance.tx_hash = 'ab'.repeat(32);
    }
    return this.#event(`allowance.${outcome}`, { allowance: { ...allowance, url: null } });
  }

  #hooked(a: FakeAccount) {
    return {
      id: a.id,
      external_ref: a.ref,
      kind: a.kind,
      address: a.address,
      deposit_address: a.address === null ? null : numbered(a.address, a.muxedId),
      muxed_id: String(a.muxedId),
      set_up_at: a.setUpAt,
    };
  }

  #event(type: string, data: unknown): WebhookEvent {
    return { id: `evt_${randomUUID()}`, type, created_at: this.#now(), data } as WebhookEvent;
  }

  sign(body: string, at = Math.floor(Date.now() / 1_000)): string {
    const key = Buffer.from(this.secret.slice(6), 'base64url');
    return `t=${at},v1=${createHmac('sha256', key).update(`${at}.${body}`).digest('hex')}`;
  }
}

/** W... for a contract, M... for an account: the address with the number. */
function numbered(address: string, id: bigint): string {
  return address.startsWith('C')
    ? encodeMuxedContractAddress(address, String(id))
    : new MuxedAccount(new Account(address, '0'), String(id)).accountId();
}

/** What a repeated answer is: the same, without the links. */
function withoutLinks(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body;
  const copy = structuredClone(body) as Record<string, unknown>;
  if ('url' in copy) copy['url'] = null;
  const setUp = copy['set_up'] as Record<string, unknown> | undefined;
  if (setUp && 'url' in setUp) setUp['url'] = null;
  return copy;
}
