import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import rateLimit from '@fastify/rate-limit';
import { type TypeBoxTypeProvider, TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import { ERROR_STATUS, LedgerError } from '@muxledger/core';
import Fastify, { type FastifyBaseLogger, type FastifyError } from 'fastify';
import { Type } from 'typebox';
import type { Approval, SigningDesk } from './desk.js';

export interface SignServerOptions {
  desk: SigningDesk;
  logger: FastifyBaseLogger;
  /** What the signing page shows to be believed. Nobody else talks to this server. */
  token: string;
  /** Requests per minute from one address of whoever uses the signing page. */
  rateLimitPerMinute?: number;
}

/** The secret of a link: 32 random bytes, as base64url. It is sent in bodies, never in URLs. */
const Token = Type.String({ pattern: '^[A-Za-z0-9_-]{43}$' });
const B64 = (most: number) => Type.String({ maxLength: most, pattern: '^[A-Za-z0-9_-]*={0,2}$' });
const OfRequest = Type.Object({ token: Token });

/**
 * What the signing page asks of the signing service. Customers reach it only through the page,
 * which holds the token; each request is reached by the secret of its link.
 */
export async function buildSignServer(options: SignServerOptions) {
  const { desk } = options;
  const token = createHash('sha256').update(options.token).digest();
  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: 64 * 1024,
    // Deploying an account, or sending a payment, takes a few ledgers.
    requestTimeout: 120_000,
    requestIdHeader: false,
    genReqId: () => `req_${crypto.randomUUID()}`,
  })
    .withTypeProvider<TypeBoxTypeProvider>()
    .setValidatorCompiler(TypeBoxValidatorCompiler);

  /** Whoever uses the page, as the page says. */
  const client = (request: { headers: Record<string, unknown>; ip: string }) => {
    const said = request.headers['x-client-ip'];
    return typeof said === 'string' && isIP(said) ? said : request.ip;
  };
  const tooMany = () => new LedgerError('rate_limited', 'Too many requests: wait a minute');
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
      throw new LedgerError('unauthorized', 'this is for the signing page only');
    }
  });
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('cache-control', 'no-store');
  });
  app.setErrorHandler((error: FastifyError | LedgerError, request, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.status(status).send({
        error: { code, message, ...(details ? { details } : {}) },
        request_id: request.id,
      });
    if (error instanceof LedgerError) {
      return send(ERROR_STATUS[error.code], error.code, error.message, error.details);
    }
    const status = (error as FastifyError).statusCode ?? 500;
    if (status < 500) return send(status, 'invalid_request', error.message);
    request.log.error({ err: error }, 'request failed');
    return send(500, 'internal', 'Something went wrong on our side. Try again in a moment');
  });

  app.get('/healthz', async () => ({ ok: true }));

  const slow = { rateLimit: { max: 20, timeWindow: 60_000 } };

  app.post('/v1/view', { schema: { body: OfRequest } }, (request) => desk.view(request.body.token));

  app.post('/v1/passkey/begin', { config: slow, schema: { body: OfRequest } }, (request) =>
    desk.beginPasskey(request.body.token),
  );

  app.post(
    '/v1/passkey/finish',
    {
      config: slow,
      schema: {
        body: Type.Object({
          token: Token,
          credential_id: B64(1_400),
          client_data_json: B64(4_096),
          authenticator_data: B64(4_096),
          public_key: B64(1_024),
        }),
      },
    },
    (request) => {
      const { token, ...made } = request.body;
      return desk.finishPasskey(token, made);
    },
  );

  app.post(
    '/v1/wallet/begin',
    {
      config: slow,
      schema: { body: Type.Object({ token: Token, address: Type.String({ maxLength: 56 }) }) },
    },
    (request) => desk.beginWallet(request.body.token, request.body.address),
  );

  app.post(
    '/v1/wallet/finish',
    {
      config: slow,
      schema: {
        body: Type.Object({
          token: Token,
          address: Type.String({ maxLength: 56 }),
          signature: Type.String({ maxLength: 200 }),
        }),
      },
    },
    (request) => {
      const { token, address, signature } = request.body;
      return desk.finishWallet(token, { address, signature });
    },
  );

  app.post('/v1/approve/begin', { config: slow, schema: { body: OfRequest } }, (request) =>
    desk.beginApproval(request.body.token),
  );

  app.post(
    '/v1/approve/finish',
    {
      config: slow,
      schema: {
        body: Type.Object({
          token: Token,
          passkey: Type.Optional(
            Type.Object({
              credential_id: B64(1_400),
              client_data_json: B64(4_096),
              authenticator_data: B64(4_096),
              signature: B64(200),
            }),
          ),
          signed_transaction: Type.Optional(Type.String({ maxLength: 32_768 })),
        }),
      },
    },
    (request) => {
      const { token, passkey, signed_transaction } = request.body;
      let approval: Approval;
      if (passkey && signed_transaction === undefined) approval = { passkey };
      else if (signed_transaction !== undefined && !passkey) approval = { signed_transaction };
      else
        throw new LedgerError('invalid_request', 'Send a passkey answer or a signed transaction');
      return desk.finishApproval(token, approval);
    },
  );

  app.post('/v1/decline', { config: slow, schema: { body: OfRequest } }, (request) =>
    desk.decline(request.body.token),
  );

  app.post('/v1/backup', { config: slow, schema: { body: OfRequest } }, (request) =>
    desk.askForBackup(request.body.token),
  );

  return app;
}
