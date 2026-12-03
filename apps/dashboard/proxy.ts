import { type NextRequest, NextResponse } from 'next/server';

/**
 * Which pages this process serves. The pay page and the signing page are for strangers and the
 * rest is not, so they should not share a process: run it with `pay`, with `sign` (on a domain of
 * its own, which passkeys belong to) and with `admin`.
 */
function serves(path: string): boolean {
  if (path === '/healthz') return true;
  const isPay = path === '/pay' || path.startsWith('/pay/');
  const isSign = path.startsWith('/s/');
  switch (process.env['DASHBOARD_PAGES'] || 'all') {
    case 'all':
      return true;
    case 'pay':
      return isPay;
    case 'sign':
      return isSign;
    default:
      return !isPay && !isSign;
  }
}

/** Strict Content-Security-Policy with a fresh nonce per request. */
export function proxy(request: NextRequest) {
  if (!serves(request.nextUrl.pathname)) return new NextResponse('Not found', { status: 404 });

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    isDev ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('content-security-policy', policy);
  response.headers.set('referrer-policy', 'no-referrer');
  response.headers.set('x-content-type-options', 'nosniff');
  response.headers.set('cache-control', 'no-store');
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
