import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import rateLimit from '@fastify/rate-limit';
import { type TypeBoxTypeProvider, TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import {
  type AccessRequest,
  assertRuns,
  type Business,
  businessesOf,
  businessKeys,
  businessWebhook,
  createBusinessKey,
  type Database,
  type Developer,
  decideAccessRequest,
  developerActor,
  ERROR_STATUS,
  finishSignIn,
  getDeveloper,
  LedgerError,
  listAccessRequests,
  pruneChallenges,
  requestAccess,
  revokeBusinessKey,
  type SecretBox,
  setBusinessWebhook,
  startSignIn,
} from '@muxledger/core';
import { signatureBytes } from '@muxledger/stellar';
import { checkWebhookTarget, checkWebhookUrl, ForbiddenTargetError } from '@muxledger/webhooks';
import Fastify, { type FastifyBaseLogger, type FastifyError } from 'fastify';
import { Type } from 'typebox';
import type { HostedAsset, MakeBusiness } from './business.js';

declare module 'fastify' {
  interface FastifyRequest {
    developer: Developer;
  }
}

export interface OnboardingOptions {
  db: Database;
  logger: FastifyBaseLogger;
  /** What the dashboard shows to be believed. Nobody else talks to this server. */
  token: string;
  /** Signs the sessions of developers. Changing it signs everybody out. */
  sessionSecret: string;
  /** Seals webhook secrets: the MUXLEDGER_ENCRYPTION_KEY of the webhooks service. */
  webhookBox: SecretBox;
  makeBusiness: MakeBusiness;
  /** What a business made here accepts. */
  assets: HostedAsset[];
  /** API keys of one business that are neither revoked nor expired. */
  maxKeys?: number;
  /** Requests per minute from one address of whoever uses the dashboard. */
  rateLimitPerMinute?: number;
  /** Wallets of whoever reads and decides requests for an invitation. */
  admins?: readonly string[];
}

const SESSION_HOURS = 12;
/** As long as the dashboard's own session. */
const DASHBOARD_KEY_HOURS = 8;
const DASHBOARD_KEY_NAME = 'Dashboard session';

const Id = Type.String({ format: 'uuid' });
const OfBusiness = Type.Object({ id: Id });
const Overlap = Type.Optional(Type.Integer({ minimum: 0, maximum: 168 }));

export async function buildOnboardingServer(options: OnboardingOptions) {
  const { db } = options;
  const secret = createHash('sha256').update(`onboarding:${options.sessionSecret}`).digest();
  const admins = new Set(options.admins ?? []);
  const token = createHash('sha256').update(options.token).digest();

  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: 16 * 1024,
    requestTimeout: 120_000,
    requestIdHeader: false,
    genReqId: () => `req_${crypto.randomUUID()}`,
  })
    .withTypeProvider<TypeBoxTypeProvider>()
    .setValidatorCompiler(TypeBoxValidatorCompiler);
  app.decorateRequest('developer');

  /** Whoever uses the dashboard, as the dashboard says. */
  const client = (request: { headers: Record<string, unknown>; ip: string }) => {
    const said = request.headers['x-client-ip'];
    return typeof said === 'string' && isIP(said) ? said : request.ip;
  };
  const tooMany = () => new LedgerError('rate_limited', 'too many requests');
  await app.register(rateLimit, {
    max: options.rateLimitPerMinute ?? 120,
    timeWindow: 60_000,
    keyGenerator: (request) => `client:${client(request)}`,
    errorResponseBuilder: tooMany,
  });

  app.addHook('onRequest', async (request) => {
    if (request.url === '/healthz') return;
    const given = /^Bearer (\S{1,200})$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if (!timingSafeEqual(createHash('sha256').update(given).digest(), token)) {
      throw new LedgerError('unauthorized', 'this is for the dashboard only');
    }
    const personal = ['/v1/me', '/v1/businesses', '/v1/admin'];
    if (!personal.some((path) => request.url.startsWith(path))) return;
    const session = request.headers['x-developer-session'];
    const id = typeof session === 'string' ? readSession(secret, session) : null;
    const developer = id ? await getDeveloper(db, id) : null;
    if (!developer) throw new LedgerError('unauthorized', 'sign in again');
    request.developer = developer;
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('cache-control', 'no-store');
  });

  app.setErrorHandler(
    (error: FastifyError | LedgerError | ForbiddenTargetError, request, reply) => {
      const send = (status: number, code: string, message: string) =>
        reply.status(status).send({ error: { code, message }, request_id: request.id });
      if (error instanceof LedgerError)
        return send(ERROR_STATUS[error.code], error.code, error.message);
      if (error instanceof ForbiddenTargetError) {
        return send(
          400,
          'invalid_request',
          `Not an address for webhooks (${error.message}). They go to https addresses that the ` +
            'whole internet can reach',
        );
      }
      const status = (error as FastifyError).statusCode ?? 500;
      if (status < 500) return send(status, 'invalid_request', error.message);
      request.log.error({ err: error }, 'request failed');
      return send(500, 'internal', 'internal error');
    },
  );

  app.get('/healthz', async () => ({ ok: true }));

  // ------------------------------------------------------------ sign-in

  app.post(
    '/v1/sign-in/challenge',
    {
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: { body: Type.Object({ address: Type.String({ maxLength: 56 }) }) },
    },
    async (request) => {
      const { nonce, message, expiresAt } = await startSignIn(db, request.body.address);
      return { nonce, message, expires_at: expiresAt.toISOString() };
    },
  );

  app.post(
    '/v1/sign-in',
    {
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        body: Type.Object({
          nonce: Type.String({ maxLength: 64 }),
          signature: Type.String({ maxLength: 200 }),
          invitation: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
        }),
      },
    },
    async (request) => {
      const signature = signatureBytes(request.body.signature.trim());
      if (!signature) {
        throw new LedgerError('invalid_request', 'a signature is 64 bytes, in base64 or hex');
      }
      const { developer, created } = await finishSignIn(db, {
        nonce: request.body.nonce,
        signature,
        invitation: request.body.invitation ?? null,
      });
      const expiresAt = new Date(Date.now() + SESSION_HOURS * 3_600_000);
      return {
        session: issueSession(secret, developer.id, expiresAt),
        expires_at: expiresAt.toISOString(),
        developer,
        created,
        admin: admins.has(developer.address),
      };
    },
  );

  app.get('/v1/me', async (request) => ({
    developer: request.developer,
    admin: admins.has(request.developer.address),
  }));

  // ------------------------------------------------------------ requests for an invitation

  // From the public form: nobody is signed in. The answer is the same whether or not this address
  // asked before.
  app.post(
    '/v1/access-requests',
    {
      config: { rateLimit: { max: 5, timeWindow: 3_600_000 } },
      schema: {
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          email: Type.String({ minLength: 3, maxLength: 254 }),
          project: Type.String({ minLength: 1, maxLength: 1_000 }),
          address: Type.Optional(Type.Union([Type.String({ maxLength: 56 }), Type.Null()])),
        }),
      },
    },
    async (request, reply) => {
      await requestAccess(db, request.body);
      return reply.status(202).send({ received: true });
    },
  );

  /** Somebody who is not an admin sees nothing here. */
  const assertAdmin = (developer: Developer) => {
    if (!admins.has(developer.address)) throw new LedgerError('not_found', 'no such endpoint');
  };

  app.get(
    '/v1/admin/access-requests',
    {
      schema: {
        querystring: Type.Object({
          status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('decided')])),
        }),
      },
    },
    async (request) => {
      assertAdmin(request.developer);
      const decided = request.query.status === 'decided';
      return { data: (await listAccessRequests(db, { decided })).map(presentRequest) };
    },
  );

  for (const [path, approve] of [
    ['approve', true],
    ['decline', false],
  ] as const) {
    app.post(
      `/v1/admin/access-requests/:id/${path}`,
      { schema: { params: Type.Object({ id: Id }) } },
      async (request) => {
        assertAdmin(request.developer);
        const decided = await decideAccessRequest(db, {
          id: request.params.id,
          approve,
          actor: developerActor(request.developer.id),
        });
        return {
          ...presentRequest(decided.request),
          ...(decided.code && { code: decided.code }),
          ...(decided.expiresAt && { code_expires_at: decided.expiresAt.toISOString() }),
        };
      },
    );
  }

  // ------------------------------------------------------------ businesses

  app.get('/v1/businesses', async (request) => ({
    data: (await businessesOf(db, request.developer.id)).map(presentBusiness),
  }));

  app.post(
    '/v1/businesses',
    {
      config: { rateLimit: { max: 3, timeWindow: 3_600_000 } },
      schema: { body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) }) },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      if (!name) throw new LedgerError('invalid_request', 'a business needs a name');
      const made = await options.makeBusiness(request.developer, name);
      request.log.info({ tenant: made.tenantId }, 'business made');
      return reply.status(201).send({
        ...presentBusiness(made),
        ...(await details(made.tenantId, made.account !== null)),
      });
    },
  );

  /**
   * Its assets, and, for a business made before pooled accounts were retired, what may be paid out
   * of its pooled account and the payout key that the server keeps for it.
   */
  const details = async (tenantId: string, pooledAccount: boolean) => {
    const { rows: assets } = await db.query<{
      code: string;
      issuer: string | null;
      contract_c: string;
    }>('SELECT code, issuer, contract_c FROM assets WHERE tenant_id = $1 ORDER BY code', [
      tenantId,
    ]);
    const { rows: keys } = await db.query<{ public_key: string }>(
      `SELECT k.public_key FROM tenants t JOIN operator_keys k ON t.operator_key_ref = 'sealed:' || k.id
        WHERE t.id = $1`,
      [tenantId],
    );
    const configured = new Map(options.assets.map((a) => [a.contract, a.limits]));
    return {
      assets: assets.map((a) => {
        const limits = pooledAccount ? configured.get(a.contract_c) : undefined;
        return {
          code: a.code,
          issuer: a.issuer,
          contract: a.contract_c,
          ...(limits && {
            payout_limits: {
              per_payout: limits.maxPerTransfer.toString(),
              per_window: limits.maxPerWindow.toString(),
              window_seconds: Number(limits.windowSeconds),
            },
          }),
        };
      }),
      payout_key: keys[0]?.public_key ?? null,
    };
  };

  app.get('/v1/businesses/:id', { schema: { params: OfBusiness } }, async (request) => {
    const { id } = request.params;
    await assertRuns(db, request.developer.id, id);
    const business = (await businessesOf(db, request.developer.id)).find((b) => b.tenantId === id)!;
    return {
      ...presentBusiness(business),
      ...(await details(id, business.account !== null)),
      webhook_url: (await businessWebhook(db, request.developer.id, id)).url,
    };
  });

  // ------------------------------------------------------------ keys

  app.get('/v1/businesses/:id/keys', { schema: { params: OfBusiness } }, async (request) => ({
    data: (await businessKeys(db, request.developer.id, request.params.id)).map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      scopes: k.scopes,
      created_at: k.created_at.toISOString(),
      last_used_at: k.last_used_at?.toISOString() ?? null,
      expires_at: k.expires_at?.toISOString() ?? null,
      revoked_at: k.revoked_at?.toISOString() ?? null,
    })),
  }));

  app.post(
    '/v1/businesses/:id/keys',
    {
      schema: {
        params: OfBusiness,
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          scopes: Type.Array(
            Type.Union([Type.Literal('read'), Type.Literal('write'), Type.Literal('withdraw')]),
            {
              minItems: 1,
              maxItems: 3,
              uniqueItems: true,
            },
          ),
          expires_in_days: Type.Optional(Type.Integer({ minimum: 1, maximum: 3_650 })),
        }),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { name, scopes, expires_in_days: days } = request.body;
      if (name.trim() === DASHBOARD_KEY_NAME) {
        throw new LedgerError('invalid_request', `"${DASHBOARD_KEY_NAME}" is the dashboard's`);
      }
      await assertRuns(db, request.developer.id, id);
      const live = (await businessKeys(db, request.developer.id, id)).filter(
        (k) =>
          !k.revoked_at &&
          (!k.expires_at || k.expires_at > new Date()) &&
          k.name !== DASHBOARD_KEY_NAME,
      );
      const most = options.maxKeys ?? 20;
      if (live.length >= most) {
        throw new LedgerError('limit_reached', `a business has up to ${most} keys; revoke one`);
      }
      const expiresAt = days ? new Date(Date.now() + days * 86_400_000) : null;
      const made = await createBusinessKey(db, request.developer.id, id, {
        name,
        scopes,
        expiresAt,
      });
      return reply.status(201).send({
        id: made.id,
        key: made.key,
        name: name.trim(),
        scopes,
        expires_at: expiresAt?.toISOString() ?? null,
      });
    },
  );

  app.delete(
    '/v1/businesses/:id/keys/:key',
    { schema: { params: Type.Object({ id: Id, key: Id }) } },
    async (request) => ({
      revoked: await revokeBusinessKey(
        db,
        request.developer.id,
        request.params.id,
        request.params.key,
      ),
    }),
  );

  /** For the dashboard's own pages, while the developer is signed in. */
  app.post(
    '/v1/businesses/:id/dashboard-key',
    { schema: { params: OfBusiness } },
    async (request) => {
      const expiresAt = new Date(Date.now() + DASHBOARD_KEY_HOURS * 3_600_000);
      // Payouts, of a business that has a pooled account: one made before they were retired.
      await assertRuns(db, request.developer.id, request.params.id);
      const business = (await businessesOf(db, request.developer.id)).find(
        (b) => b.tenantId === request.params.id,
      )!;
      const { key } = await createBusinessKey(db, request.developer.id, request.params.id, {
        name: DASHBOARD_KEY_NAME,
        scopes: business.account === null ? ['read', 'write'] : ['read', 'write', 'withdraw'],
        expiresAt,
      });
      return { key, expires_at: expiresAt.toISOString() };
    },
  );

  // ------------------------------------------------------------ webhooks

  app.get('/v1/businesses/:id/webhook', { schema: { params: OfBusiness } }, async (request) =>
    businessWebhook(db, request.developer.id, request.params.id),
  );

  app.put(
    '/v1/businesses/:id/webhook',
    {
      config: { rateLimit: { max: 20, timeWindow: 60_000 } },
      schema: {
        params: OfBusiness,
        body: Type.Object({
          url: Type.Union([Type.String({ minLength: 1, maxLength: 2_000 }), Type.Null()]),
          overlap_hours: Overlap,
        }),
      },
    },
    async (request) => {
      const { id } = request.params;
      await assertRuns(db, request.developer.id, id);
      let url: string | null = null;
      if (request.body.url !== null) {
        // Webhooks of somebody who only signed in go where the whole internet can reach.
        const policy = { allowHttp: false, allowPrivate: false };
        const parsed = checkWebhookUrl(request.body.url.trim(), policy);
        await checkWebhookTarget(parsed, policy);
        url = parsed.href;
      }
      const secret = await setBusinessWebhook(db, options.webhookBox, request.developer.id, id, {
        url,
        overlapHours: request.body.overlap_hours ?? 24,
      });
      return { url, secret };
    },
  );

  app.post(
    '/v1/businesses/:id/webhook/rotate',
    {
      config: { rateLimit: { max: 20, timeWindow: 60_000 } },
      schema: { params: OfBusiness, body: Type.Object({ overlap_hours: Overlap }) },
    },
    async (request) => ({
      secret: await setBusinessWebhook(
        db,
        options.webhookBox,
        request.developer.id,
        request.params.id,
        { overlapHours: request.body.overlap_hours ?? 24 },
      ),
    }),
  );

  // Challenges that nobody can use any more.
  const pruning = setInterval(() => {
    pruneChallenges(db).catch((error: unknown) =>
      app.log.warn({ err: error }, 'cannot prune sign-in challenges'),
    );
  }, 600_000);
  pruning.unref();
  app.addHook('onClose', async () => clearInterval(pruning));

  await app.ready();
  return app;
}

export type OnboardingServer = Awaited<ReturnType<typeof buildOnboardingServer>>;

function presentRequest(r: AccessRequest) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    project: r.project,
    address: r.address,
    created_at: r.createdAt.toISOString(),
    decision: r.decision,
    decided_at: r.decidedAt?.toISOString() ?? null,
  };
}

function presentBusiness(b: Business) {
  return {
    id: b.tenantId,
    name: b.name,
    account: b.account,
    created_at: b.createdAt.toISOString(),
  };
}

/** `<payload>.<mac>`: who, and until when. */
export function issueSession(secret: Buffer, developerId: string, expiresAt: Date): string {
  const payload = Buffer.from(
    JSON.stringify({ d: developerId, e: Math.floor(expiresAt.getTime() / 1_000) }),
  ).toString('base64url');
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

/** The developer of a session, if it is one that this server made and it has not expired. */
export function readSession(secret: Buffer, session: string): string | null {
  const [payload, given, ...rest] = session.split('.');
  if (!payload || !given || rest.length > 0 || session.length > 400) return null;
  const expected = mac(secret, payload);
  const actual = Buffer.from(given, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const { d, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      d: unknown;
      e: unknown;
    };
    if (typeof d !== 'string' || typeof e !== 'number' || e * 1_000 <= Date.now()) return null;
    return d;
  } catch {
    return null;
  }
}

const mac = (secret: Buffer, payload: string) =>
  createHmac('sha256', secret).update(`session:${payload}`).digest();
