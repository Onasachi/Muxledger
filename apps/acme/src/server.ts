import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type Acme, Refused } from './acme.js';
import { Limiter, makeSession, readSession } from './auth.js';
import type { User } from './store.js';

const HOURS = 12;
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/qr.js': ['qr.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

/** The app's own server. The browser talks to this, and to nothing else. */
export function serve(acme: Acme, files: string): Server {
  const { config, journal, store } = acme;
  const limiter = new Limiter();
  const cookieName = config.insecureCookie ? 'acme' : '__Host-acme';
  const content = new Map(
    Object.entries(FILES).map(([path, [file, type]]) => [
      path,
      { type, body: readFileSync(`${files}/${file}`) },
    ]),
  );

  const address = (request: IncomingMessage) => {
    // The last one is what the proxy saw; what is before that, anybody can write.
    const forwarded = String(request.headers['x-forwarded-for'] ?? '');
    const last = forwarded.split(',').at(-1)?.trim();
    return (config.trustProxy && last) || request.socket.remoteAddress || 'unknown';
  };

  const limit = (key: string, max: number, minutes: number) => {
    if (!limiter.take(key, max, minutes * 60_000)) {
      throw new Refused(429, 'That was too often. Please wait a little.');
    }
  };

  const userOf = (request: IncomingMessage): User => {
    const cookies = String(request.headers.cookie ?? '').split(';');
    const prefix = `${cookieName}=`;
    const token = cookies.map((c) => c.trim()).find((c) => c.startsWith(prefix));
    const id = token && readSession(config.secret, token.slice(prefix.length));
    const user = id ? store.byId(id) : undefined;
    if (!user) throw new Refused(401, 'Please sign in.');
    return user;
  };

  const session = (response: ServerResponse, value: string, seconds: number) =>
    response.setHeader(
      'set-cookie',
      `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${
        config.insecureCookie ? '' : '; Secure'
      }`,
    );

  /** Only from our own pages: others can send a form, but not this type, nor this origin. */
  const input = async (request: IncomingMessage): Promise<Record<string, string>> => {
    const origin = request.headers.origin ?? '';
    if (!URL.canParse(origin) || new URL(origin).host !== request.headers.host) {
      throw new Refused(403, 'Please load the page again.');
    }
    if (!String(request.headers['content-type']).startsWith('application/json')) {
      throw new Refused(415, 'That is not JSON.');
    }
    const body = parse(await read(request, 8_192));
    const fields = Object.entries(body && typeof body === 'object' ? body : {});
    return Object.fromEntries(
      fields.filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
  };

  const routes: Record<
    string,
    (request: IncomingMessage, response: ServerResponse) => Promise<unknown>
  > = {
    'GET /healthz': async () => ({ ok: true }),

    'GET /api/start': async () => ({
      invite: config.invite !== null,
      gift: config.gift.length > 0,
    }),

    'POST /api/signup': async (request, response) => {
      const { name = '', password = '', invite = '' } = await input(request);
      limit(`signup ${address(request)}`, 10, 60);
      const user = await acme.signUp({ name, password, invite });
      const until = Date.now() + HOURS * 3_600_000;
      session(response, makeSession(config.secret, user.id, until), HOURS * 3_600);
      return { ok: true };
    },

    'POST /api/signin': async (request, response) => {
      const { name = '', password = '' } = await input(request);
      limit(`signin ${address(request)}`, 30, 15);
      limit(`signin name ${name.trim().toLowerCase().slice(0, 40)}`, 10, 15);
      const user = await acme.signIn({ name, password });
      const until = Date.now() + HOURS * 3_600_000;
      session(response, makeSession(config.secret, user.id, until), HOURS * 3_600);
      return { ok: true };
    },

    'POST /api/signout': async (request, response) => {
      await input(request);
      session(response, '', 0);
      return { ok: true };
    },

    'GET /api/me': async (request) => {
      const user = userOf(request);
      limit(`me ${user.id}`, 120, 1);
      return acme.overview(user);
    },

    'POST /api/send': async (request) => {
      const user = userOf(request);
      const { to = '', asset = '', amount = '', note = '', requestId = '' } = await input(request);
      limit(`move ${user.id}`, 30, 1);
      await acme.send(user, { to, asset, amount, note, requestId });
      return { ok: true };
    },

    'POST /api/withdraw': async (request) => {
      const user = userOf(request);
      const fields = await input(request);
      const { asset = '', amount = '', destination = '', password = '', requestId = '' } = fields;
      limit(`move ${user.id}`, 30, 1);
      limit(`withdraw ${user.id}`, 10, 5);
      await acme.withdraw(user, { asset, amount, destination, password, requestId });
      return { ok: true };
    },

    'POST /api/gift': async (request) => {
      const user = userOf(request);
      await input(request);
      limit(`move ${user.id}`, 30, 1);
      limit(`gift ${address(request)}`, 10, 60);
      await acme.gift(user);
      return { ok: true };
    },

    'GET /api/events': async (request, response) => {
      const user = userOf(request);
      const send = (type: string, data: unknown) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      const stop = journal.subscribe(user.id, (update) =>
        send(update.type, update.type === 'line' ? update.line : {}),
      );
      if (!stop) throw new Refused(429, 'There are too many windows open.');
      response.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream' });
      send('lines', journal.lines(user.id));
      const beat = setInterval(() => response.write(': still here\n\n'), 20_000);
      request.once('close', () => {
        clearInterval(beat);
        stop();
      });
      return undefined;
    },

    'POST /hooks/muxledger': async (request, response) => {
      const body = await read(request, 262_144);
      const signature = request.headers['x-muxledger-signature'];
      const ok = await acme.webhook(body, typeof signature === 'string' ? signature : null);
      response.writeHead(ok ? 204 : 400, HEADERS).end();
      return undefined;
    },
  };

  return createServer({ requestTimeout: 30_000 }, async (request, response) => {
    try {
      const path = (request.url ?? '/').split('?')[0]!;
      const file = request.method === 'GET' ? content.get(path) : undefined;
      if (file) {
        response.writeHead(200, { ...HEADERS, 'content-type': file.type }).end(file.body);
        return;
      }
      const route = routes[`${request.method} ${path}`];
      if (!route) throw new Refused(404, 'There is nothing here.');
      const answer = await route(request, response);
      if (answer !== undefined) json(response, 200, answer);
    } catch (error) {
      if (response.headersSent) {
        response.end();
      } else if (error instanceof Refused) {
        json(response, error.status, { error: error.message });
      } else {
        console.error(error);
        json(response, 500, { error: 'Something went wrong.' });
      }
    }
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response
    .writeHead(status, { ...HEADERS, 'content-type': 'application/json' })
    .end(JSON.stringify(body));
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused(400, 'That was not understood.');
  }
}

async function read(request: IncomingMessage, most: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > most) throw new Refused(413, 'That is too much.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
