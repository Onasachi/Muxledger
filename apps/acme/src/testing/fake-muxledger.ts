import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WebhookEvent } from '@muxledger/sdk';

interface FakeCustomer {
  id: string;
  ref: string;
  address: string;
  balances: Map<string, bigint>;
  held: Map<string, bigint>;
  entries: Record<string, unknown>[];
}

interface FakePayout {
  withdrawal_id: string;
  customer_id: string;
  asset: string;
  amount: string;
  fee: string;
  destination: string;
  status: string;
  tx_hash: string | null;
  error: { code: string; message: string } | null;
  created_at: string;
}

/** As much of MuxLedger's API as this app uses, with the same rules about money and keys. */
export class FakeMuxLedger {
  readonly secret = `whsec_${Buffer.alloc(32, 7).toString('base64url')}`;
  readonly apiKey = 'mxl_the_key_of_acme';
  readonly customers = new Map<string, FakeCustomer>();
  readonly payouts: FakePayout[] = [];
  readonly transfers = new Map<string, Record<string, unknown>>();
  /** What was asked, with its idempotency key. */
  readonly calls: { method: string; path: string; key: string | null; body: unknown }[] = [];
  down = false;
  url = '';
  readonly #answers = new Map<string, { status: number; body: unknown }>();
  readonly #server: Server;
  #clock = Date.parse('2026-12-01T10:00:00Z');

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
      if (keyed !== null && result.status < 400) this.#answers.set(keyed, result);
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

  byRef(ref: string): FakeCustomer {
    return [...this.customers.values()].find((c) => c.ref === ref)!;
  }

  #now(): string {
    this.#clock += 1_000;
    return new Date(this.#clock).toISOString();
  }

  #move(id: string, asset: string, amount: bigint, entry: Record<string, unknown>): void {
    const customer = this.customers.get(id)!;
    customer.balances.set(asset, (customer.balances.get(asset) ?? 0n) + amount);
    customer.entries.unshift({
      entry_id: randomUUID(),
      asset,
      amount: String(amount),
      ledger: null,
      created_at: this.#now(),
      ...entry,
    });
  }

  #available(id: string, asset: string): bigint {
    const c = this.customers.get(id)!;
    return (c.balances.get(asset) ?? 0n) - (c.held.get(asset) ?? 0n);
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
    if (kind === 'customers' && method === 'POST') {
      const customer: FakeCustomer = {
        id: randomUUID(),
        ref: body['external_ref']!,
        address: `W${randomUUID()
          .replaceAll(/[^a-z2-7]/g, '')
          .toUpperCase()
          .padEnd(68, 'A')}`,
        balances: new Map(),
        held: new Map(),
        entries: [],
      };
      this.customers.set(customer.id, customer);
      return {
        status: 201,
        body: { customer_id: customer.id, external_ref: customer.ref, address_w: customer.address },
      };
    }
    if (kind === 'customers' && sub === 'balances') {
      const customer = this.customers.get(id!)!;
      return {
        status: 200,
        body: {
          data: ['USDC', 'XLM'].map((asset) => ({
            asset,
            balance: String(customer.balances.get(asset) ?? 0n),
            held: String(customer.held.get(asset) ?? 0n),
            available: String(this.#available(id!, asset)),
          })),
        },
      };
    }
    if (kind === 'customers' && sub === 'entries') {
      return { status: 200, body: { data: this.customers.get(id!)!.entries, next_cursor: null } };
    }
    if (kind === 'transfers' && method === 'POST') {
      const { from_customer_id: from, to_customer_id: to, asset, amount, memo } = body;
      if (this.#available(from!, asset!) < BigInt(amount!))
        return refuse(409, 'insufficient_funds');
      const transfer = {
        transfer_id: randomUUID(),
        from_customer_id: from,
        to_customer_id: to,
        asset,
        amount,
        memo: memo ?? null,
      };
      this.transfers.set(transfer.transfer_id, transfer);
      const entry = { reason: 'transfer', ref_type: 'transfer', ref_id: transfer.transfer_id };
      this.#move(from!, asset!, -BigInt(amount!), entry);
      this.#move(to!, asset!, BigInt(amount!), entry);
      return { status: 201, body: transfer };
    }
    if (kind === 'transfers') return { status: 200, body: this.transfers.get(id!) };
    if (kind === 'withdrawals' && method === 'POST') {
      const total = BigInt(body['amount']!) + BigInt(body['fee'] ?? 0);
      if (this.#available(body['customer_id']!, body['asset']!) < total) {
        return refuse(409, 'insufficient_funds');
      }
      const customer = this.customers.get(body['customer_id']!)!;
      customer.held.set(body['asset']!, (customer.held.get(body['asset']!) ?? 0n) + total);
      const payout: FakePayout = {
        withdrawal_id: randomUUID(),
        customer_id: customer.id,
        asset: body['asset']!,
        amount: body['amount']!,
        fee: body['fee'] ?? '0',
        destination: body['destination']!,
        status: 'pending',
        tx_hash: null,
        error: null,
        created_at: this.#now(),
      };
      this.payouts.unshift(payout);
      return { status: 202, body: payout };
    }
    if (kind === 'withdrawals') {
      const of = url.searchParams.get('customer_id');
      return {
        status: 200,
        body: { data: this.payouts.filter((p) => p.customer_id === of), next_cursor: null },
      };
    }
    return refuse(404, 'not_found');
  }

  /** Somebody paid a customer's address. Returns what the business is told. */
  deposit(ref: string, asset: string, amount: bigint, txHash = 'ab'.repeat(32)): WebhookEvent {
    const customer = this.byRef(ref);
    this.#move(customer.id, asset, amount, {
      reason: 'deposit',
      ref_type: 'chain_event',
      ref_id: '7',
      ledger: 77,
    });
    return {
      id: `evt_${randomUUID()}`,
      type: 'deposit.credited',
      created_at: this.#now(),
      data: {
        customer_id: customer.id,
        external_ref: ref,
        asset,
        amount: String(amount),
        ledger: 77,
        tx_hash: txHash,
        event_id: randomUUID(),
      },
    } as unknown as WebhookEvent;
  }

  /** How a payout ends. Returns what the business is told. */
  settle(payout: FakePayout, code?: string): WebhookEvent {
    const customer = this.customers.get(payout.customer_id)!;
    const total = BigInt(payout.amount) + BigInt(payout.fee);
    customer.held.set(payout.asset, customer.held.get(payout.asset)! - total);
    payout.status = code ? 'failed' : 'confirmed';
    payout.error = code ? { code, message: code } : null;
    payout.tx_hash = code ? null : 'cd'.repeat(32);
    if (!code) {
      this.#move(customer.id, payout.asset, -BigInt(payout.amount), { reason: 'withdrawal' });
      if (payout.fee !== '0') {
        this.#move(customer.id, payout.asset, -BigInt(payout.fee), { reason: 'fee' });
      }
    }
    return {
      id: `evt_${randomUUID()}`,
      type: code ? 'withdrawal.failed' : 'withdrawal.confirmed',
      created_at: this.#now(),
      data: { ...payout, external_ref: customer.ref },
    } as unknown as WebhookEvent;
  }

  sign(body: string, at = Math.floor(Date.now() / 1_000)): string {
    const key = Buffer.from(this.secret.slice(6), 'base64url');
    return `t=${at},v1=${createHmac('sha256', key).update(`${at}.${body}`).digest('hex')}`;
  }
}
