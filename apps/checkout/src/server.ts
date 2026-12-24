import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Limiter, makeSession, readSession } from './auth.js';
import { type Checkout, Refused } from './checkout.js';
import type { Payer, Shop } from './store.js';

const SHOP_HOURS = 12;
const PAYER_DAYS = 90;
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['shop.html', 'text/html; charset=utf-8'],
  '/shop.js': ['shop.js', 'text/javascript; charset=utf-8'],
  '/pay.js': ['pay.js', 'text/javascript; charset=utf-8'],
  '/common.js': ['common.js', 'text/javascript; charset=utf-8'],
  '/qr.js': ['qr.js', 'text/javascript; charset=utf-8'],
  '/wallet.js': ['wallet.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
/** Every link has the same page: it reads its link from the address. */
const PAY_PAGE = /^\/p\/([a-z0-9]{1,40})$/;
const PAGE_API =
  /^\/api\/p\/([a-z0-9]{1,40})(\/passkey|\/subscribe|\/unsubscribe|\/wallet|\/wallet\/submit)?$/;

/** The pages talk to this server only: even a wallet's payment is sent from here. */
const HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

export function serve(checkout: Checkout, files: string): Server {
  const { config, store } = checkout;
  const limiter = new Limiter();
  const shopCookie = config.insecureCookie ? 'shop' : '__Host-shop';
  const payerCookie = config.insecureCookie ? 'payer' : '__Host-payer';
  const content = new Map(
    Object.entries(FILES)
      .filter(([, [file]]) => existsSync(`${files}/${file}`))
      .map(([path, [file, type]]) => [path, { type, body: readFileSync(`${files}/${file}`) }]),
  );
  if (!content.has('/wallet.js')) {
    console.warn('public/wallet.js is not built: run `pnpm --filter @muxledger/checkout build`.');
  }
  const payPage = readFileSync(`${files}/pay.html`);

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

  const cookie = (request: IncomingMessage, name: string): string | null => {
    const prefix = `${name}=`;
    const found = String(request.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(prefix));
    return found ? readSession(config.secret, found.slice(prefix.length)) : null;
  };

  const setCookie = (response: ServerResponse, name: string, value: string, seconds: number) => {
    const previous = response.getHeader('set-cookie');
    const line = `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${
      config.insecureCookie ? '' : '; Secure'
    }`;
    response.setHeader('set-cookie', [...(Array.isArray(previous) ? previous : []), line]);
  };

  const shopOf = (request: IncomingMessage): Shop => {
    const id = cookie(request, shopCookie);
    const shop = id ? store.shop(id) : undefined;
    if (!shop) throw new Refused(401, 'Please sign in.');
    return shop;
  };

  const payerOf = (request: IncomingMessage): Payer | undefined => {
    const id = cookie(request, payerCookie);
    return id ? store.payer(id) : undefined;
  };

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

  const signedIn = (response: ServerResponse, shop: Shop) => {
    const until = Date.now() + SHOP_HOURS * 3_600_000;
    setCookie(response, shopCookie, makeSession(config.secret, shop.id, until), SHOP_HOURS * 3_600);
  };

  const routes: Record<
    string,
    (request: IncomingMessage, response: ServerResponse) => Promise<unknown>
  > = {
    'GET /healthz': async () => ({ ok: true }),

    'GET /api/start': async () => ({ invite: config.invite !== null }),

    'POST /api/signup': async (request, response) => {
      const { name = '', password = '', invite = '' } = await input(request);
      limit(`signup ${address(request)}`, 10, 60);
      signedIn(response, await checkout.signUp({ name, password, invite }));
      return { ok: true };
    },

    'POST /api/signin': async (request, response) => {
      const { name = '', password = '' } = await input(request);
      limit(`signin ${address(request)}`, 30, 15);
      limit(`signin name ${name.trim().toLowerCase().slice(0, 40)}`, 10, 15);
      signedIn(response, await checkout.signIn({ name, password }));
      return { ok: true };
    },

    'POST /api/signout': async (request, response) => {
      await input(request);
      setCookie(response, shopCookie, '', 0);
      return { ok: true };
    },

    'GET /api/shop': async (request) => {
      const shop = shopOf(request);
      limit(`shop ${shop.id}`, 120, 1);
      return checkout.shopView(shop);
    },

    'POST /api/links': async (request) => {
      const shop = shopOf(request);
      const {
        title = '',
        asset = '',
        amount = '',
        reusable = '',
        every = '',
      } = await input(request);
      limit(`links ${shop.id}`, 30, 10);
      return checkout.createLink(shop, {
        title,
        asset,
        amount,
        reusable: reusable === 'true',
        ...(every !== '' && { every: Number(every) }),
      });
    },

    'POST /api/subscribers/stop': async (request) => {
      const shop = shopOf(request);
      const { id = '' } = await input(request);
      await checkout.stopSubscription(shop, id);
      return { ok: true };
    },

    'POST /api/links/close': async (request) => {
      const shop = shopOf(request);
      const { slug = '' } = await input(request);
      await checkout.closeLink(shop, slug);
      return { ok: true };
    },

    'POST /hooks/muxledger': async (request, response) => {
      const body = await read(request, 262_144);
      const signature = request.headers['x-muxledger-signature'];
      const ok = await checkout.webhook(body, typeof signature === 'string' ? signature : null);
      response.writeHead(ok ? 204 : 400, HEADERS).end();
      return undefined;
    },
  };

  /** The pay page's own calls: what the link is, and paying it with a passkey. */
  const pageApi = async (
    request: IncomingMessage,
    response: ServerResponse,
    slug: string,
    action: string | undefined,
  ): Promise<unknown> => {
    if (action === '/wallet' && request.method === 'POST') {
      const { from = '' } = await input(request);
      limit(`wallet ${address(request)}`, 30, 10);
      return checkout.walletPrepare(slug, from);
    }
    if (action === '/wallet/submit' && request.method === 'POST') {
      const { xdr = '', hash = '' } = await input(request);
      limit(`wallet ${address(request)}`, 30, 10);
      return checkout.walletSubmit(slug, xdr, hash);
    }
    if (action === '/unsubscribe' && request.method === 'POST') {
      const payer = payerOf(request);
      if (!payer) throw new Refused(404, 'You have no subscription here.');
      limit(`pay ${address(request)}`, 20, 10);
      return checkout.unsubscribe(payer, slug);
    }
    const passkey = action === '/passkey' || action === '/subscribe';
    if (!passkey && request.method === 'GET') {
      limit(`page ${address(request)}`, 240, 1);
      return checkout.page(slug, payerOf(request));
    }
    if (passkey && request.method === 'POST') {
      const { requestId = '' } = await input(request);
      limit(`pay ${address(request)}`, 20, 10);
      let payer = payerOf(request);
      if (!payer) {
        limit(`payer ${address(request)}`, 10, 60);
        if (store.payerCount >= 5_000) throw new Refused(503, 'This demo is full.');
        payer = await store.addPayer();
        const until = Date.now() + PAYER_DAYS * 86_400_000;
        setCookie(
          response,
          payerCookie,
          makeSession(config.secret, payer.id, until),
          PAYER_DAYS * 86_400,
        );
      }
      return action === '/subscribe'
        ? checkout.subscribe(payer, slug, requestId)
        : checkout.payWithPasskey(payer, slug, requestId);
    }
    throw new Refused(405, 'That is not done here.');
  };

  return createServer({ requestTimeout: 90_000 }, async (request, response) => {
    try {
      const path = (request.url ?? '/').split('?')[0]!;
      const file = request.method === 'GET' ? content.get(path) : undefined;
      if (file) {
        response.writeHead(200, { ...HEADERS, 'content-type': file.type }).end(file.body);
        return;
      }
      if (request.method === 'GET' && PAY_PAGE.test(path)) {
        response.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8' });
        response.end(payPage);
        return;
      }
      const page = PAGE_API.exec(path);
      const route = routes[`${request.method} ${path}`];
      let answer: unknown;
      if (page) answer = await pageApi(request, response, page[1]!, page[2]);
      else if (route) answer = await route(request, response);
      else throw new Refused(404, 'There is nothing here.');
      if (answer !== undefined) json(response, HEADERS, 200, answer);
    } catch (error) {
      if (response.headersSent) {
        response.end();
      } else if (error instanceof Refused) {
        json(response, HEADERS, error.status, { error: error.message });
      } else {
        console.error(error);
        json(response, HEADERS, 500, { error: 'Something went wrong.' });
      }
    }
  });
}

function json(
  response: ServerResponse,
  headers: Record<string, string>,
  status: number,
  body: unknown,
): void {
  response
    .writeHead(status, { ...headers, 'content-type': 'application/json' })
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
