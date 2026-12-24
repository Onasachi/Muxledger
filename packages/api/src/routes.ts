import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import {
  askForAllowance,
  askForDevice,
  askForPayment,
  askToEndAllowance,
  askToSetUp,
  assetTotals,
  assignSuspense,
  cancelSigningRequest,
  createCustomer,
  createCustomerAccount,
  customerBalances,
  customerEntries,
  feeAccountOf,
  findByMuxedId,
  getAllowance,
  getCursor,
  getCustomer,
  getCustomerAccount,
  getSigningRequest,
  getTenant,
  getTransfer,
  getWithdrawal,
  hasPool,
  type IdempotentResponse,
  idempotent,
  LedgerError,
  latestReconciliations,
  listAccountDeposits,
  listAllowances,
  listAssets,
  listCustomerAccounts,
  listCustomers,
  listDeliveries,
  listIgnored,
  listSigningRequests,
  listSuspense,
  listTenants,
  listUnlisted,
  listWithdrawals,
  networkFeesPaidBy,
  parseAmount,
  parseNonNegative,
  pauseWithdrawals,
  reconciliationHistory,
  redeliver,
  requestReconciliation,
  requestWithdrawal,
  resolveAsset,
  resumeWithdrawals,
  type Scope,
  setCustomerStatus,
  setNetworkFeesPaidBy,
  type Tx,
  transfer,
  type WithdrawalStatus,
} from '@muxledger/core';
import { decodeMuxedContract, isMuxedContract, readHolding } from '@muxledger/stellar';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawServerDefault,
} from 'fastify';
import { Type } from 'typebox';
import * as present from './present.js';
import * as s from './schemas.js';
import type { ApiOptions } from './server.js';

type App = FastifyInstance<
  RawServerDefault,
  import('node:http').IncomingMessage,
  import('node:http').ServerResponse,
  FastifyBaseLogger,
  TypeBoxTypeProvider
>;

const errors = {
  '4xx': s.ErrorBody,
  '5xx': s.ErrorBody,
};
const requires = (scope: Scope) => ({ scope });
/** Of a pooled account, which a business made since they were retired has not: refused for it. */
const ofPool = (scope: Scope) => ({ scope, pooled: true });
const idempotencyHeader = Type.Object({
  'idempotency-key': Type.Optional(
    Type.String({ description: 'Required. Repeating a request with the same key is safe.' }),
  ),
});

export function registerRoutes(app: App, options: ApiOptions): void {
  const { db } = options;

  function idempotencyKey(request: FastifyRequest): string {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 255) {
      throw new LedgerError(
        'idempotency_key_required',
        'this call requires an Idempotency-Key header of 1 to 255 characters',
      );
    }
    return key;
  }

  /** Runs a mutation at most once per Idempotency-Key. */
  async function mutate(
    request: FastifyRequest,
    reply: FastifyReply,
    fn: (tx: Tx, key: string) => Promise<IdempotentResponse>,
  ): Promise<never> {
    const key = idempotencyKey(request);
    const response = await idempotent(
      db,
      {
        tenantId: request.apiKey.tenantId,
        key,
        route: `${request.method} ${request.routeOptions.url}`,
        method: request.method,
        path: request.url,
        body: request.body,
      },
      (tx) => fn(tx, key),
    );
    if (response.replayed) reply.header('idempotent-replayed', 'true');
    return reply.status(response.status).send(response.body) as never;
  }

  const actor = (request: FastifyRequest) => `api_key:${request.apiKey.id}`;

  /** The signing page, where customers do what is asked of them. */
  const signingPage = options.signingPageUrl ? new URL(options.signingPageUrl) : null;
  function linkTo(token: string): string {
    return new URL(`s/${token}`, signingPage!).href;
  }
  function offered(): void {
    if (!signingPage) {
      throw new LedgerError(
        'unavailable',
        'this server offers no accounts that customers hold: it has no signing page',
      );
    }
  }

  /**
   * Asks a customer for something, at most once per Idempotency-Key. The link is in the answer to
   * the call that made it, and in no other: what is kept for repeating the answer has no link.
   */
  async function ask(
    request: FastifyRequest,
    reply: FastifyReply,
    fn: (tx: Tx) => Promise<{ body: Record<string, unknown>; token: string }>,
    put: (body: Record<string, unknown>, url: string) => void,
  ): Promise<never> {
    const key = idempotencyKey(request);
    offered();
    let token: string | null = null;
    const response = await idempotent(
      db,
      {
        tenantId: request.apiKey.tenantId,
        key,
        route: `${request.method} ${request.routeOptions.url}`,
        method: request.method,
        path: request.url,
        body: request.body,
      },
      async (tx) => {
        const made = await fn(tx);
        token = made.token;
        return { status: 201, body: made.body };
      },
    );
    let body = response.body as Record<string, unknown>;
    if (response.replayed) reply.header('idempotent-replayed', 'true');
    else if (token !== null) {
      body = structuredClone(body);
      put(body, linkTo(token));
    }
    return reply.status(response.status).send(body) as never;
  }

  // ------------------------------------------------------------ accounts that customers hold

  app.post(
    '/v1/accounts',
    {
      config: requires('write'),
      schema: {
        summary: 'Ask a customer to make an account that only they control',
        description:
          'Returns the account, which waits for the customer, and the link to the signing page ' +
          'where they make it: with a passkey, or with their own Stellar wallet. Nobody else, ' +
          'neither you nor MuxLedger, can move what it holds.',
        tags: ['accounts'],
        headers: idempotencyHeader,
        body: s.CreateAccount,
        response: { 201: s.CreatedAccount, ...errors },
      },
    },
    (request, reply) =>
      ask(
        request,
        reply,
        async (tx) => {
          const { tenantId } = request.apiKey;
          const made = await createCustomerAccount(tx, tenantId, request.body.external_ref);
          const asked = await askToSetUp(tx, tenantId, made.id, {
            returnUrl: request.body.return_url ?? null,
            ...(request.body.expires_in !== undefined && { expiresIn: request.body.expires_in }),
          });
          return {
            body: { account: present.account(made), set_up: present.link(asked.request) },
            token: asked.token,
          };
        },
        (body, url) => {
          (body['set_up'] as Record<string, unknown>)['url'] = url;
        },
      ),
  );

  app.get(
    '/v1/accounts',
    {
      config: requires('read'),
      schema: {
        summary: 'List accounts that customers hold, newest first',
        tags: ['accounts'],
        querystring: Type.Object({
          ...s.PageQuery,
          external_ref: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
          kind: Type.Optional(
            Type.Union([Type.Literal('passkey'), Type.Literal('wallet'), Type.Literal('none')]),
          ),
        }),
        response: { 200: s.page(s.Account), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^[0-9a-f-]{36}$/);
      const { external_ref, kind } = request.query;
      const accounts = await listCustomerAccounts(db, request.apiKey.tenantId, {
        limit,
        ...(cursor && { before: cursor }),
        ...(external_ref && { externalRef: external_ref }),
        ...(kind && { kind }),
      });
      return paged(accounts, limit, present.account, (a) => a.id);
    },
  );

  app.get(
    '/v1/accounts/:id',
    {
      config: requires('read'),
      schema: {
        summary: 'An account that a customer holds',
        tags: ['accounts'],
        params: s.IdParams,
        response: { 200: s.Account, ...errors },
      },
    },
    async (request) =>
      present.account(await getCustomerAccount(db, request.apiKey.tenantId, request.params.id)),
  );

  app.get(
    '/v1/fee-account',
    {
      config: requires('read'),
      schema: {
        summary: 'Where the network fees of your customers come from',
        description:
          'Your business pays the fees of what its customers do: making accounts, adding ' +
          'devices, payments. Keep XLM here; on Testnet it gets some by itself. It has no say ' +
          'over anybody’s money.',
        tags: ['accounts'],
        response: { 200: s.FeeAccount, ...errors },
      },
    },
    async (request) => {
      offered();
      const found = await feeAccountOf(db, request.apiKey.tenantId);
      if (!found) {
        throw new LedgerError(
          'not_found',
          'your fee account is made within a minute of your business: ask again soon',
        );
      }
      const { rpc } = options;
      if (!rpc) throw new LedgerError('unavailable', 'this server reads nothing from the chain');
      const native = await readHolding(
        rpc,
        options.networkPassphrase,
        { contract: '', code: 'XLM', issuer: null },
        found.address,
      );
      return {
        address: found.address,
        balance: native.balance.toString(),
        paid_by: await networkFeesPaidBy(db, request.apiKey.tenantId),
        created_at: found.createdAt.toISOString(),
      };
    },
  );

  app.patch(
    '/v1/fee-account',
    {
      config: requires('write'),
      schema: {
        summary: 'Who pays the network fees of what your customers pay out',
        description:
          '`business`: you, from your fee account. `customer`: they do, from their own account: a ' +
          'passkey account pays the fee back in XLM with the same approval, a wallet pays its own. ' +
          'Making accounts and adding backup devices you pay either way.',
        tags: ['accounts'],
        headers: idempotencyHeader,
        body: Type.Object(
          { paid_by: Type.Union([Type.Literal('business'), Type.Literal('customer')]) },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({
            paid_by: Type.Union([Type.Literal('business'), Type.Literal('customer')]),
          }),
          ...errors,
        },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => ({
        status: 200,
        body: {
          paid_by: await setNetworkFeesPaidBy(
            tx,
            request.apiKey.tenantId,
            request.body.paid_by,
            actor(request),
          ),
        },
      })),
  );

  app.get(
    '/v1/accounts/:id/balances',
    {
      config: requires('read'),
      schema: {
        summary: 'What an account that a customer holds has, as the chain says',
        description: 'Of each asset that your business lists. Read from the network, now.',
        tags: ['accounts'],
        params: s.IdParams,
        response: { 200: Type.Object({ data: Type.Array(s.AccountBalance) }), ...errors },
      },
    },
    async (request) => {
      const { tenantId } = request.apiKey;
      const account = await getCustomerAccount(db, tenantId, request.params.id);
      const address = account.address;
      if (address === null) {
        throw new LedgerError('not_set_up', 'the customer has not made this account yet');
      }
      const { rpc } = options;
      if (!rpc) {
        throw new LedgerError('unavailable', 'this server reads no balances from the chain');
      }
      const assets = await listAssets(db, tenantId);
      const data = await Promise.all(
        assets.map(async (asset) => {
          const holding = await readHolding(rpc, options.networkPassphrase, asset, address);
          return {
            asset: asset.issuer ? `${asset.code}:${asset.issuer}` : 'native',
            asset_contract: asset.contract,
            issuer: asset.issuer,
            decimals: asset.decimals,
            balance: holding.balance.toString(),
            trustline: holding.trustline,
          };
        }),
      );
      return { data };
    },
  );

  app.get(
    '/v1/accounts/:id/deposits',
    {
      config: requires('read'),
      schema: {
        summary: 'What arrived in an account that a customer holds, newest first',
        description:
          'As it was seen on the chain, from when the account was made: the same as the ' +
          '`deposit.received` webhooks.',
        tags: ['accounts'],
        params: s.IdParams,
        querystring: Type.Object({ ...s.PageQuery }),
        response: { 200: s.page(s.AccountDeposit), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^[0-9a-f-]{36}$/);
      const deposits = await listAccountDeposits(db, request.apiKey.tenantId, request.params.id, {
        limit,
        ...(cursor && { before: cursor }),
      });
      return paged(deposits, limit, present.accountDeposit, (d) => d.id);
    },
  );

  app.post(
    '/v1/accounts/:id/set-up-links',
    {
      config: requires('write'),
      schema: {
        summary: 'A new link for the customer to make their account',
        description: 'For when the first one expired. Whichever the customer uses first counts.',
        tags: ['accounts'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.AskCustomer,
        response: { 201: s.Link, ...errors },
      },
    },
    (request, reply) =>
      ask(
        request,
        reply,
        async (tx) => {
          const asked = await askToSetUp(tx, request.apiKey.tenantId, request.params.id, {
            returnUrl: request.body.return_url ?? null,
            ...(request.body.expires_in !== undefined && { expiresIn: request.body.expires_in }),
          });
          return { body: present.link(asked.request), token: asked.token };
        },
        (body, url) => {
          body['url'] = url;
        },
      ),
  );

  app.post(
    '/v1/accounts/:id/device-links',
    {
      config: requires('write'),
      schema: {
        summary: 'A link for the customer to add a backup device to their passkey account',
        description:
          'They make a passkey on the new device, and approve it with one that they have. If ' +
          'they lose a device, the other still moves their money.',
        tags: ['accounts'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.AskCustomer,
        response: { 201: s.Link, ...errors },
      },
    },
    (request, reply) =>
      ask(
        request,
        reply,
        async (tx) => {
          const asked = await askForDevice(tx, request.apiKey.tenantId, request.params.id, {
            returnUrl: request.body.return_url ?? null,
            ...(request.body.expires_in !== undefined && { expiresIn: request.body.expires_in }),
          });
          return { body: present.link(asked.request), token: asked.token };
        },
        (body, url) => {
          body['url'] = url;
        },
      ),
  );

  app.post(
    '/v1/accounts/:id/payments',
    {
      config: requires('write'),
      schema: {
        summary: 'Ask a customer to approve a payment out of their account',
        description:
          'Returns the payment, which waits for the customer, and the link where they approve ' +
          'or decline it. Nothing moves unless they approve it, with their passkey or wallet.',
        tags: ['payments'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.CreatePayment,
        response: { 201: s.Payment, ...errors },
      },
    },
    (request, reply) =>
      ask(
        request,
        reply,
        async (tx) => {
          const { asset, amount, destination, return_url, expires_in } = request.body;
          const asked = await askForPayment(tx, request.apiKey.tenantId, request.params.id, {
            asset,
            amount: parseAmount(amount),
            destination,
            returnUrl: return_url ?? null,
            ...(expires_in !== undefined && { expiresIn: expires_in }),
          });
          return { body: present.payment(asked.request), token: asked.token };
        },
        (body, url) => {
          body['url'] = url;
        },
      ),
  );

  app.get(
    '/v1/payments',
    {
      config: requires('read'),
      schema: {
        summary: 'List payments asked of customers, newest first',
        tags: ['payments'],
        querystring: Type.Object({
          ...s.PageQuery,
          account_id: Type.Optional(s.Uuid),
        }),
        response: { 200: s.page(s.Payment), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^[0-9a-f-]{36}$/);
      const payments = await listSigningRequests(db, request.apiKey.tenantId, {
        limit,
        kind: 'payment',
        ...(cursor && { before: cursor }),
        ...(request.query.account_id && { accountId: request.query.account_id }),
      });
      return paged(
        payments,
        limit,
        (p) => present.payment(p),
        (p) => p.id,
      );
    },
  );

  app.get(
    '/v1/payments/:id',
    {
      config: requires('read'),
      schema: {
        summary: 'A payment asked of a customer',
        tags: ['payments'],
        params: s.IdParams,
        response: { 200: s.Payment, ...errors },
      },
    },
    async (request) => {
      const found = await getSigningRequest(db, request.apiKey.tenantId, request.params.id);
      if (found.kind !== 'payment') throw new LedgerError('request_not_found', 'no such payment');
      return present.payment(found);
    },
  );

  app.post(
    '/v1/payments/:id/cancel',
    {
      config: requires('write'),
      schema: {
        summary: 'Call off a payment that still waits for the customer',
        tags: ['payments'],
        headers: idempotencyHeader,
        params: s.IdParams,
        response: { 200: s.Payment, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => {
        const found = await getSigningRequest(tx, request.apiKey.tenantId, request.params.id);
        if (found.kind !== 'payment') throw new LedgerError('request_not_found', 'no such payment');
        return {
          status: 200,
          body: present.payment(await cancelSigningRequest(tx, request.apiKey.tenantId, found.id)),
        };
      }),
  );

  // ------------------------------------------------------------ allowances

  app.post(
    '/v1/accounts/:id/allowances',
    {
      config: requires('write'),
      schema: {
        summary: 'Ask a customer for an allowance: what your key may take, to one address',
        description:
          'Returns the allowance, which waits for the customer, and the link where they approve ' +
          'or decline it. Once they approve it with their passkey, a rule on their account lets ' +
          'your key `spender` move up to `amount` at a time, and `per_period` in any ' +
          '`period_seconds`, of this asset, to `destination` only, until they end it or ' +
          '`valid_until`. The network enforces it. Passkey accounts only.',
        tags: ['allowances'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.CreateAllowance,
        response: { 201: s.Allowance, ...errors },
      },
    },
    (request, reply) =>
      ask(
        request,
        reply,
        async (tx) => {
          const b = request.body;
          const tenantId = request.apiKey.tenantId;
          const asked = await askForAllowance(tx, tenantId, request.params.id, {
            asset: b.asset,
            amount: parseAmount(b.amount),
            perPeriod: b.per_period === undefined ? null : parseAmount(b.per_period),
            periodSeconds: b.period_seconds,
            destination: b.destination,
            spender: b.spender,
            validUntil: b.valid_until === undefined ? null : timeOf(b.valid_until),
            returnUrl: b.return_url ?? null,
            ...(b.expires_in !== undefined && { expiresIn: b.expires_in }),
          });
          return {
            body: present.allowance(await getAllowance(tx, tenantId, asked.request.id)),
            token: asked.token,
          };
        },
        (body, url) => {
          body['url'] = url;
        },
      ),
  );

  app.get(
    '/v1/accounts/:id/allowances',
    {
      config: requires('read'),
      schema: {
        summary: 'The allowances asked of a customer, newest first',
        tags: ['allowances'],
        params: s.IdParams,
        querystring: Type.Object(s.PageQuery),
        response: { 200: s.page(s.Allowance), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^[0-9a-f-]{36}$/);
      const allowances = await listAllowances(db, request.apiKey.tenantId, request.params.id, {
        limit,
        ...(cursor && { before: cursor }),
      });
      return paged(
        allowances,
        limit,
        (a) => present.allowance(a),
        (a) => a.id,
      );
    },
  );

  app.get(
    '/v1/allowances/:id',
    {
      config: requires('read'),
      schema: {
        summary: 'An allowance asked of a customer',
        tags: ['allowances'],
        params: s.IdParams,
        response: { 200: s.Allowance, ...errors },
      },
    },
    async (request) =>
      present.allowance(await getAllowance(db, request.apiKey.tenantId, request.params.id)),
  );

  app.post(
    '/v1/allowances/:id/end-links',
    {
      config: requires('write'),
      schema: {
        summary: 'A link for the customer to end an allowance that is active',
        description:
          'They approve the removal of its rule with their passkey; then it is ended, and your ' +
          'key can take nothing more.',
        tags: ['allowances'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.AskCustomer,
        response: { 201: s.EndLink, ...errors },
      },
    },
    (request, reply) =>
      ask(
        request,
        reply,
        async (tx) => {
          const asked = await askToEndAllowance(tx, request.apiKey.tenantId, request.params.id, {
            returnUrl: request.body.return_url ?? null,
            ...(request.body.expires_in !== undefined && { expiresIn: request.body.expires_in }),
          });
          return { body: present.endLink(asked.request), token: asked.token };
        },
        (body, url) => {
          body['url'] = url;
        },
      ),
  );

  // ------------------------------------------------------------ customers

  app.post(
    '/v1/customers',
    {
      config: ofPool('write'),
      schema: {
        summary: 'Create a customer and their W... deposit address',
        tags: ['customers'],
        headers: idempotencyHeader,
        body: s.CreateCustomer,
        response: { 201: s.Customer, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => ({
        status: 201,
        body: present.customer(
          await createCustomer(tx, request.apiKey.tenantId, request.body.external_ref),
        ),
      })),
  );

  app.get(
    '/v1/customers',
    {
      config: ofPool('read'),
      schema: {
        summary: 'List customers, newest first',
        tags: ['customers'],
        querystring: Type.Object({
          ...s.PageQuery,
          external_ref: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
          match: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 255,
              description: 'Exactly a reference, address, muxed ID or ID.',
            }),
          ),
          search: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 255,
              description: 'Part of a reference, or an address, muxed ID or ID.',
            }),
          ),
        }),
        response: { 200: s.page(s.Customer), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^\d{1,20}$/);
      const { external_ref, match, search } = request.query;
      const customers = await listCustomers(db, request.apiKey.tenantId, {
        limit,
        ...(cursor && { before: cursor }),
        ...(external_ref && { externalRef: external_ref }),
        ...(match && { match }),
        ...(search && { search }),
      });
      return paged(customers, limit, present.customer, (c) => c.muxedId.toString());
    },
  );

  app.get(
    '/v1/customers/:id',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Customer and address',
        tags: ['customers'],
        params: s.IdParams,
        response: { 200: s.Customer, ...errors },
      },
    },
    async (request) =>
      present.customer(await getCustomer(db, request.apiKey.tenantId, request.params.id)),
  );

  app.patch(
    '/v1/customers/:id',
    {
      config: ofPool('write'),
      schema: {
        summary: 'Enable or disable a customer',
        description: 'Deposits to a disabled customer go to suspense.',
        tags: ['customers'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.UpdateCustomer,
        response: { 200: s.Customer, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => ({
        status: 200,
        body: present.customer(
          await setCustomerStatus(
            tx,
            request.apiKey.tenantId,
            request.params.id,
            request.body.status,
            actor(request),
          ),
        ),
      })),
  );

  app.get(
    '/v1/customers/:id/balances',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Balances per asset',
        tags: ['customers'],
        params: s.IdParams,
        response: { 200: Type.Object({ data: Type.Array(s.Balance) }), ...errors },
      },
    },
    async (request) => {
      const { tenantId } = request.apiKey;
      const { id } = await getCustomer(db, tenantId, request.params.id);
      return { data: (await customerBalances(db, tenantId, id)).map(present.balance) };
    },
  );

  app.get(
    '/v1/customers/:id/entries',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Ledger history, newest first',
        tags: ['customers'],
        params: s.IdParams,
        querystring: Type.Object({
          ...s.PageQuery,
          asset: Type.Optional(Type.String({ maxLength: 128 })),
        }),
        response: { 200: s.page(s.Entry), ...errors },
      },
    },
    async (request) => {
      const { tenantId } = request.apiKey;
      const { limit, cursor } = paging(request.query, /^\d{1,18}$/);
      const { id } = await getCustomer(db, tenantId, request.params.id);
      const asset = request.query.asset && (await resolveAsset(db, tenantId, request.query.asset));
      const entries = await customerEntries(db, tenantId, id, {
        limit,
        ...(cursor && { before: cursor }),
        ...(asset && { assetId: asset.id }),
      });
      return paged(entries, limit, present.entry, (e) => e.id);
    },
  );

  // ------------------------------------------------------------ transfers

  app.post(
    '/v1/transfers',
    {
      config: ofPool('write'),
      schema: {
        summary: 'Move money between two customers, without a chain transaction',
        tags: ['transfers'],
        headers: idempotencyHeader,
        body: s.CreateTransfer,
        response: { 201: s.Transfer, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => {
        const { body } = request;
        const result = await transfer(tx, request.apiKey.tenantId, {
          from: body.from_customer_id,
          to: body.to_customer_id,
          asset: body.asset,
          amount: parseAmount(body.amount),
          ...(body.memo !== undefined && { memo: body.memo }),
        });
        return { status: 201, body: present.transfer(result) };
      }),
  );

  app.get(
    '/v1/transfers/:id',
    {
      config: ofPool('read'),
      schema: {
        summary: 'A transfer',
        tags: ['transfers'],
        params: s.IdParams,
        response: { 200: s.Transfer, ...errors },
      },
    },
    async (request) =>
      present.transfer(await getTransfer(db, request.apiKey.tenantId, request.params.id)),
  );

  // ------------------------------------------------------------ withdrawals

  app.post(
    '/v1/withdrawals',
    {
      config: ofPool('withdraw'),
      schema: {
        summary: 'Pay out to any address',
        tags: ['withdrawals'],
        headers: idempotencyHeader,
        body: s.CreateWithdrawal,
        response: { 202: s.Withdrawal, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx, idempotencyKey) => {
        const { body } = request;
        const result = await requestWithdrawal(tx, request.apiKey.tenantId, {
          customerId: body.customer_id,
          asset: body.asset,
          amount: parseAmount(body.amount),
          destination: body.destination,
          idempotencyKey,
          ...(body.fee !== undefined && { fee: parseNonNegative(body.fee, 'fee') }),
        });
        return { status: 202, body: present.withdrawal(result) };
      }),
  );

  app.get(
    '/v1/withdrawals',
    {
      config: ofPool('read'),
      schema: {
        summary: 'List payouts, newest first',
        tags: ['withdrawals'],
        querystring: Type.Object({
          ...s.PageQuery,
          status: Type.Optional(
            Type.Union([
              Type.Literal('pending'),
              Type.Literal('submitted'),
              Type.Literal('confirmed'),
              Type.Literal('failed'),
            ]),
          ),
          customer_id: Type.Optional(s.Uuid),
        }),
        response: { 200: s.page(s.Withdrawal), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^[0-9a-f-]{36}$/i);
      const { status, customer_id } = request.query;
      const list = await listWithdrawals(db, request.apiKey.tenantId, {
        limit,
        ...(cursor && { before: cursor }),
        ...(status && { status: status as WithdrawalStatus }),
        ...(customer_id && { customerId: customer_id }),
      });
      return paged(list, limit, present.withdrawal, (w) => w.id);
    },
  );

  app.get(
    '/v1/withdrawals/:id',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Payout status',
        tags: ['withdrawals'],
        params: s.IdParams,
        response: { 200: s.Withdrawal, ...errors },
      },
    },
    async (request) =>
      present.withdrawal(await getWithdrawal(db, request.apiKey.tenantId, request.params.id)),
  );

  app.post(
    '/v1/withdrawals/pause',
    {
      config: ofPool('withdraw'),
      schema: {
        summary: 'Stop all payouts',
        description:
          'Payouts that are already signed are still followed to their end. Takes effect ' +
          'every time, also when a key is used again: an old answer must not pass for a stop.',
        tags: ['withdrawals'],
        headers: idempotencyHeader,
        body: s.Pause,
        response: { 200: s.PauseState, ...errors },
      },
    },
    async (request) => {
      idempotencyKey(request);
      const { tenantId } = request.apiKey;
      return db.tx(async (tx) => {
        await pauseWithdrawals(tx, tenantId, request.body.reason, actor(request));
        return present.pauseState(await getTenant(tx, tenantId));
      });
    },
  );

  app.post(
    '/v1/withdrawals/resume',
    {
      config: ofPool('withdraw'),
      schema: {
        summary: 'Allow payouts again, e.g. after a reconciliation mismatch was understood',
        description:
          'Wants to hear since when they were stopped, as GET /v1/status says: if they were ' +
          'stopped for another reason meanwhile, nobody has looked into that yet.',
        tags: ['withdrawals'],
        headers: idempotencyHeader,
        body: s.Resume,
        response: { 200: s.PauseState, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => {
        const { tenantId } = request.apiKey;
        const since = new Date(request.body.since);
        if (Number.isNaN(since.getTime())) {
          throw new LedgerError('invalid_request', 'since must be a time');
        }
        await resumeWithdrawals(tx, tenantId, actor(request), since);
        return { status: 200, body: present.pauseState(await getTenant(tx, tenantId)) };
      }),
  );

  // ------------------------------------------------------------ suspense

  app.get(
    '/v1/suspense',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Unassigned deposits, newest first',
        tags: ['suspense'],
        querystring: Type.Object({
          ...s.PageQuery,
          status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('assigned')])),
        }),
        response: { 200: s.page(s.Suspense), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^\d{1,18}$/);
      const items = await listSuspense(db, request.apiKey.tenantId, {
        limit,
        status: request.query.status ?? 'open',
        ...(cursor && { before: cursor }),
      });
      return paged(items, limit, present.suspense, (i) => i.row);
    },
  );

  app.post(
    '/v1/suspense/:id/assign',
    {
      config: ofPool('write'),
      schema: {
        summary: 'Credit a suspense deposit to a customer',
        tags: ['suspense'],
        headers: idempotencyHeader,
        params: s.IdParams,
        body: s.AssignSuspense,
        response: { 200: s.Suspense, ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => ({
        status: 200,
        body: present.suspense(
          await assignSuspense(tx, request.apiKey.tenantId, {
            id: request.params.id,
            customerId: request.body.customer_id,
            actor: actor(request),
          }),
        ),
      })),
  );

  // ------------------------------------------------------------ operations

  app.get(
    '/v1/reconciliation',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Latest reconciliation result per asset',
        tags: ['operations'],
        response: { 200: s.Reconciliation, ...errors },
      },
    },
    async (request) => {
      const { tenantId } = request.apiKey;
      const [tenant, assets, results] = await Promise.all([
        getTenant(db, tenantId),
        listAssets(db, tenantId),
        latestReconciliations(db, tenantId),
      ]);
      const oldest = Date.now() - (options.reconcileStaleMs ?? 900_000);
      const judge = (): 'ok' | 'mismatch' | 'stale' | 'unknown' => {
        if (results.some((r) => r.status === 'mismatch')) return 'mismatch';
        if (results.length < Math.max(1, assets.length)) return 'unknown';
        return results.some((r) => r.createdAt.getTime() < oldest) ? 'stale' : 'ok';
      };
      return {
        status: judge(),
        withdrawals: present.pauseState(tenant),
        data: results.map(present.reconciliation),
      };
    },
  );

  app.get(
    '/v1/reconciliation/history',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Past reconciliation results, newest first',
        tags: ['operations'],
        querystring: Type.Object({
          limit: s.PageQuery.limit,
          only: Type.Optional(Type.Literal('mismatch')),
        }),
        response: { 200: Type.Object({ data: Type.Array(s.ReconciliationResult) }), ...errors },
      },
    },
    async (request) => ({
      data: (
        await reconciliationHistory(db, request.apiKey.tenantId, {
          limit: paging(request.query, /^$/).limit,
          onlyMismatches: request.query.only === 'mismatch',
        })
      ).map(present.reconciliation),
    }),
  );

  app.post(
    '/v1/reconciliation/run',
    {
      config: ofPool('write'),
      schema: {
        summary: 'Ask for a reconciliation now',
        tags: ['operations'],
        headers: idempotencyHeader,
        response: { 202: Type.Object({ requested: Type.Boolean() }), ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => {
        await requestReconciliation(tx, request.apiKey.tenantId);
        return { status: 202, body: { requested: true } };
      }),
  );

  app.get(
    '/v1/assets',
    {
      config: requires('read'),
      schema: {
        summary: 'Allow-listed assets and their totals',
        tags: ['operations'],
        response: { 200: Type.Object({ data: Type.Array(s.Asset) }), ...errors },
      },
    },
    async (request) => {
      const { tenantId } = request.apiKey;
      const assets = await listAssets(db, tenantId);
      return {
        data: await Promise.all(
          assets.map(async (a) => present.asset(a, await assetTotals(db, tenantId, a.id))),
        ),
      };
    },
  );

  app.get(
    '/v1/unlisted-tokens',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Tokens sent to the pool that are not allow-listed',
        description: 'Not booked. Events of unlisted tokens can be forged by anyone.',
        tags: ['operations'],
        response: { 200: Type.Object({ data: Type.Array(s.UnlistedToken) }), ...errors },
      },
    },
    async (request) => ({
      data: (await listUnlisted(db, request.apiKey.tenantId, 100)).map(present.unlisted),
    }),
  );

  app.get(
    '/v1/ignored-events',
    {
      config: ofPool('read'),
      schema: {
        summary: 'Latest payments in tokens that are not allow-listed, newest first',
        description:
          'For finding out what somebody sent. Not booked, and not complete: the latest 20 per ' +
          'token. Anyone can emit events like these.',
        tags: ['operations'],
        querystring: Type.Object({
          limit: s.PageQuery.limit,
          tx_hash: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          token: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        }),
        response: { 200: Type.Object({ data: Type.Array(s.IgnoredEvent) }), ...errors },
      },
    },
    async (request) => {
      const { tx_hash, token } = request.query;
      const events = await listIgnored(db, request.apiKey.tenantId, {
        limit: paging(request.query, /^$/).limit,
        ...(tx_hash && { txHash: tx_hash }),
        ...(token && { token }),
      });
      return { data: events.map(present.ignored) };
    },
  );

  app.get(
    '/v1/webhooks/deliveries',
    {
      config: requires('read'),
      schema: {
        summary: 'Webhook deliveries, newest first',
        tags: ['webhooks'],
        querystring: Type.Object({
          ...s.PageQuery,
          status: Type.Optional(
            Type.Union([
              Type.Literal('pending'),
              Type.Literal('delivered'),
              Type.Literal('failed'),
            ]),
          ),
        }),
        response: { 200: s.page(s.Delivery), ...errors },
      },
    },
    async (request) => {
      const { limit, cursor } = paging(request.query, /^\d{1,18}$/);
      const list = await listDeliveries(db, request.apiKey.tenantId, {
        limit,
        ...(cursor && { before: cursor }),
        ...(request.query.status && { status: request.query.status }),
      });
      return paged(list, limit, present.delivery, (d) => d.cursor);
    },
  );

  app.post(
    '/v1/webhooks/deliveries/:id/redeliver',
    {
      config: requires('write'),
      schema: {
        summary: 'Deliver a webhook again',
        tags: ['webhooks'],
        headers: idempotencyHeader,
        params: s.IdParams,
        response: { 202: Type.Object({ queued: Type.Boolean() }), ...errors },
      },
    },
    (request, reply) =>
      mutate(request, reply, async (tx) => {
        if (!(await redeliver(tx, request.apiKey.tenantId, request.params.id))) {
          throw new LedgerError('not_found', 'no such delivery');
        }
        return { status: 202, body: { queued: true } };
      }),
  );

  app.get(
    '/v1/status',
    {
      config: requires('read'),
      schema: {
        summary: 'Health of this tenant',
        tags: ['operations'],
        response: { 200: s.Status, ...errors },
      },
    },
    async (request) => {
      const { tenantId } = request.apiKey;
      /** How far what arrives has been read: at its pooled account, or at its customers' own. */
      const reading = async (pool: boolean) => {
        if (!pool) {
          const { rows } = await db.query<{ ledger_seq: string; updated_at: Date }>(
            'SELECT ledger_seq, updated_at FROM account_watch WHERE id = 1',
          );
          return {
            ledger: Number(rows[0]?.ledger_seq ?? 0),
            latest_ledger: null,
            lag: null,
            latest_closed_at: null,
            polled_at: rows[0]?.updated_at.toISOString() ?? null,
            error: null,
          };
        }
        const cursor = await getCursor(db, tenantId, 'main');
        return {
          ledger: cursor.ledgerSeq,
          latest_ledger: cursor.latestLedger,
          lag:
            cursor.latestLedger === null
              ? null
              : Math.max(0, cursor.latestLedger - cursor.ledgerSeq),
          latest_closed_at: cursor.latestClosedAt?.toISOString() ?? null,
          polled_at: cursor.polledAt?.toISOString() ?? null,
          error: cursor.error,
        };
      };
      const [tenant, open] = await Promise.all([
        getTenant(db, tenantId),
        db.query<{ withdrawals: string; suspense: string; webhooks: string; failed: string }>(
          `SELECT
             (SELECT count(*) FROM withdrawals
               WHERE tenant_id = $1 AND status IN ('pending','submitted')) AS withdrawals,
             (SELECT count(*) FROM chain_events
               WHERE tenant_id = $1 AND status = 'suspense') AS suspense,
             (SELECT count(*) FROM outbox
               WHERE tenant_id = $1 AND delivered_at IS NULL AND failed_at IS NULL) AS webhooks,
             (SELECT count(*) FROM outbox
               WHERE tenant_id = $1 AND failed_at IS NOT NULL) AS failed`,
          [tenantId],
        ),
      ]);
      const counts = open.rows[0]!;
      return {
        tenant: { tenant_id: tenant.id, name: tenant.name, account: tenant.account },
        network_passphrase: options.networkPassphrase,
        withdrawals: present.pauseState(tenant),
        ingestion: await reading(hasPool(tenant)),
        open: {
          withdrawals: Number(counts.withdrawals),
          suspense: Number(counts.suspense),
          webhooks: Number(counts.webhooks),
          failed_webhooks: Number(counts.failed),
        },
      };
    },
  );

  // ------------------------------------------------------------ public

  app.get('/healthz', { schema: { hide: true }, config: { rateLimit: false } }, async () => ({
    ok: true,
  }));

  app.get('/readyz', { schema: { hide: true }, config: { rateLimit: false } }, async (_, reply) => {
    try {
      await db.query('SELECT 1');
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  if (options.publicPay) {
    app.get(
      '/v1/public/pay/:id',
      {
        // The pay page asks on behalf of everybody who opens it.
        config: { rateLimit: { max: 10 * (options.rateLimitPerMinute ?? 600) } },
        schema: {
          summary: 'What a payer needs to know about a deposit address',
          tags: ['public'],
          security: [],
          params: Type.Object({ id: Type.String({ maxLength: 128 }) }),
          response: { 200: s.PublicPay, ...errors },
        },
      },
      async (request) => {
        const address = request.params.id;
        const notFound = () => new LedgerError('not_found', 'no such deposit address');
        if (!isMuxedContract(address)) throw notFound();
        const { contractId, id } = decodeMuxedContract(address);
        const tenant = (await listTenants(db)).find((t) => t.account === contractId);
        const customer = tenant && (await findByMuxedId(db, tenant.id, id));
        if (!tenant || customer?.status !== 'active') throw notFound();
        const assets = (await listAssets(db, tenant.id)).filter((a) => a.enabled);
        return {
          name: tenant.name,
          address_w: address,
          network_passphrase: options.networkPassphrase,
          assets: assets.map((a) => ({
            asset: a.code,
            asset_contract: a.contract,
            issuer: a.issuer,
            decimals: a.decimals,
          })),
        };
      },
    );
  }
}

function paging(query: { limit?: string; cursor?: string }, cursorFormat: RegExp) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (limit < 1 || limit > 200) {
    throw new LedgerError('invalid_request', 'limit must be between 1 and 200');
  }
  if (query.cursor !== undefined && !cursorFormat.test(query.cursor)) {
    throw new LedgerError('invalid_request', 'not a cursor returned by this endpoint');
  }
  return { limit, cursor: query.cursor };
}

function paged<T, U>(
  items: T[],
  limit: number,
  map: (item: T) => U,
  cursorOf: (item: T) => string,
) {
  const last = items.length === limit ? items.at(-1) : undefined;
  return { data: items.map(map), next_cursor: last === undefined ? null : cursorOf(last) };
}

/** A time as the API takes it: ISO 8601. */
function timeOf(text: string): Date {
  const time = new Date(text);
  if (Number.isNaN(time.getTime())) {
    throw new LedgerError('invalid_request', 'valid_until is not an ISO 8601 time');
  }
  return time;
}
