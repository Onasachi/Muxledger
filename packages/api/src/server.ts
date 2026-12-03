import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { type TypeBoxTypeProvider, TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import {
  type ApiKey,
  authenticate,
  type Database,
  ERROR_STATUS,
  getTenant,
  LedgerError,
  pooled,
  type Scope,
  sha256,
} from '@muxledger/core';
import type { RpcClient } from '@muxledger/stellar';
import Fastify, { type FastifyBaseLogger, type FastifyError } from 'fastify';
import { registerRoutes } from './routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    apiKey: ApiKey;
  }
  interface FastifyContextConfig {
    /** Scope a key needs. Routes without one are public. */
    scope?: Scope;
    /**
     * Of a pooled account: refused, as `no_pooled_account`, for a business without one, whose
     * customers hold their own accounts.
     */
    pooled?: boolean;
  }
}

export interface ApiOptions {
  db: Database;
  networkPassphrase: string;
  logger: FastifyBaseLogger;
  /** Requests per minute and API key. */
  rateLimitPerMinute?: number;
  /** Reconciliations older than this say nothing about now. */
  reconcileStaleMs?: number;
  /** Serve what the hosted pay page needs without authentication. */
  publicPay?: boolean;
  /** Proxies whose forwarding headers are believed: how many, or their addresses. */
  trustProxy?: false | number | string;
  /**
   * Where customers make accounts that they alone control, and approve payments: the signing
   * page. Without it, this API offers no such accounts.
   */
  signingPageUrl?: string;
  /** Where balances of customers' own accounts are read: the chain. */
  rpc?: RpcClient;
}

export async function buildServer(options: ApiOptions) {
  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: 64 * 1024,
    // Whoever sends slowly does not get to keep a connection.
    requestTimeout: 30_000,
    trustProxy:
      typeof options.trustProxy === 'number'
        ? (_, hop) => hop < (options.trustProxy as number)
        : (options.trustProxy ?? false),
    requestIdHeader: false,
    genReqId: () => `req_${crypto.randomUUID()}`,
  })
    .withTypeProvider<TypeBoxTypeProvider>()
    // Strict, unlike Fastify's default: no coercion, so a JSON number (which may
    // already have lost digits) is refused where a string of digits is required, and no
    // silent removal of unknown fields.
    .setValidatorCompiler(TypeBoxValidatorCompiler);

  app.decorateRequest('apiKey');

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'MuxLedger',
        version: '1',
        description:
          'Virtual accounts for Stellar smart accounts. Amounts are strings in the smallest unit of the asset. Every mutating call requires an `Idempotency-Key` header.',
      },
      components: {
        securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } },
      },
      security: [{ apiKey: [] }],
    },
  });

  const perMinute = options.rateLimitPerMinute ?? 600;
  const tooMany = () => new LedgerError('rate_limited', 'too many requests');
  await app.register(rateLimit, {
    max: perMinute,
    timeWindow: 60_000,
    // After authentication: what counts is the key, not whatever was sent as one.
    hook: 'preParsing',
    keyGenerator: (request) =>
      request.apiKey ? `key:${request.apiKey.id}` : `address:${request.ip}`,
    errorResponseBuilder: tooMany,
  });
  const failures = app.createRateLimit({
    max: Math.min(60, perMinute),
    timeWindow: 60_000,
    keyGenerator: (request) => `failed:${request.ip}`,
  });
  /** Keys that have worked. Whoever shares an address with somebody who guesses can go on. */
  const working = new Set<string>();

  app.addHook('onRequest', async (request, reply) => {
    const { scope } = request.routeOptions.config;
    if (!scope) return;
    const token = /^Bearer (\S{1,200})$/.exec(request.headers.authorization ?? '')?.[1];
    const digest = token ? sha256(token).toString('base64') : '';
    if (!working.has(digest)) {
      const limit = await failures(request, { increment: false });
      if (!limit.isAllowed && limit.isExceeded) {
        reply.header('retry-after', limit.ttlInSeconds);
        throw tooMany();
      }
    }
    const key = token ? await authenticate(options.db, token) : null;
    if (!key) {
      working.delete(digest);
      await failures(request);
      throw new LedgerError('unauthorized', 'missing or invalid API key');
    }
    if (working.size >= 10_000) working.clear();
    working.add(digest);
    if (!key.scopes.includes(scope)) {
      throw new LedgerError('forbidden', `this API key lacks the "${scope}" scope`);
    }
    if (request.routeOptions.config.pooled) pooled(await getTenant(options.db, key.tenantId));
    request.apiKey = key;
  });

  // Text that Postgres cannot store as it is. Refused here, as the mistake that it is.
  app.addHook('preValidation', async (request) => {
    for (const part of [request.params, request.query, request.body]) {
      if (!isStorable(part)) {
        throw new LedgerError('invalid_request', 'text contains characters that are not valid');
      }
    }
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
  });

  app.setErrorHandler((error: FastifyError | LedgerError, request, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.status(status).send({
        error: { code, message, ...(details !== undefined && { details }) },
        request_id: request.id,
      });

    if (error instanceof LedgerError) {
      return send(ERROR_STATUS[error.code], error.code, error.message, error.details);
    }
    const status = error.statusCode ?? 500;
    if (status < 500) return send(status, 'invalid_request', error.message);
    request.log.error({ err: error }, 'request failed');
    // Never leak internals.
    return send(500, 'internal', 'internal error');
  });

  app.setNotFoundHandler({ preHandler: app.rateLimit() }, (request, reply) =>
    reply.status(404).send({
      error: { code: 'not_found', message: 'no such endpoint' },
      request_id: request.id,
    }),
  );

  registerRoutes(app, options);
  await app.ready();
  return app;
}

/** No NUL, and no half of a surrogate pair, anywhere in it. */
function isStorable(value: unknown): boolean {
  // (However deep it is.)
  for (const rest = [value]; rest.length > 0; ) {
    const part = rest.pop();
    if (typeof part === 'string' && (!part.isWellFormed() || part.includes('\0'))) return false;
    if (part === null || typeof part !== 'object') continue;
    for (const [key, more] of Object.entries(part)) rest.push(key, more);
  }
  return true;
}

export type ApiServer = Awaited<ReturnType<typeof buildServer>>;
