import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { type TypeBoxTypeProvider, TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import {
  type ApiKey,
  authenticate,
  type Database,
  ERROR_STATUS,
  LedgerError,
  type Scope,
  sha256,
} from '@muxledger/core';
import Fastify, { type FastifyBaseLogger, type FastifyError } from 'fastify';
import { registerRoutes } from './routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    apiKey: ApiKey;
  }
  interface FastifyContextConfig {
    /** Scope a key needs. Routes without one are public. */
    scope?: Scope;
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
  /** Addresses of proxies whose forwarding headers are believed. */
  trustProxy?: boolean | string;
}

export async function buildServer(options: ApiOptions) {
  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: 64 * 1024,
    trustProxy: options.trustProxy ?? false,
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

  await app.register(rateLimit, {
    max: options.rateLimitPerMinute ?? 600,
    timeWindow: 60_000,
    // Per key where there is one. Hashed, so keys do not sit in the limiter's memory.
    keyGenerator: (request) =>
      request.headers.authorization
        ? sha256(request.headers.authorization).toString('base64')
        : request.ip,
    errorResponseBuilder: () => new LedgerError('rate_limited', 'too many requests'),
  });

  app.addHook('onRequest', async (request) => {
    const { scope } = request.routeOptions.config;
    if (!scope) return;
    const match = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '');
    const key = match && (await authenticate(options.db, match[1]!));
    if (!key) throw new LedgerError('unauthorized', 'missing or invalid API key');
    if (!key.scopes.includes(scope)) {
      throw new LedgerError('forbidden', `this API key lacks the "${scope}" scope`);
    }
    request.apiKey = key;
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

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: { code: 'not_found', message: 'no such endpoint' },
      request_id: request.id,
    }),
  );

  registerRoutes(app, options);
  await app.ready();
  return app;
}

export type ApiServer = Awaited<ReturnType<typeof buildServer>>;
