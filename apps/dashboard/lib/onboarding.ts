import 'server-only';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { developerSession, endSession } from './session';

/**
 * The onboarding service: sign-in with a wallet, and the businesses of developers. Only this
 * server talks to it, with a token of its own; the browser never does.
 */
export function onboardingEnabled(): boolean {
  return Boolean(process.env['ONBOARDING_URL'] && process.env['ONBOARDING_TOKEN']);
}

export class OnboardingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Business {
  id: string;
  name: string;
  /** Its pooled account, of a business made before they were retired; null since. */
  account: string | null;
  created_at: string;
}

export interface BusinessDetails extends Business {
  assets: {
    code: string;
    issuer: string | null;
    contract: string;
    payout_limits?: { per_payout: string; per_window: string; window_seconds: number };
  }[];
  payout_key: string | null;
  webhook_url?: string | null;
}

export interface Key {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

/** The address of whoever is at the screen, as the proxy in front says. */
async function clientIp(): Promise<string | null> {
  const forwarded = (await headers()).get('x-forwarded-for');
  // (The last is the one the proxy in front of this server added.)
  return forwarded?.split(',').at(-1)?.trim() || null;
}

async function call<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: { body?: unknown; session?: string; timeoutMs?: number } = {},
): Promise<T> {
  const url = process.env['ONBOARDING_URL'];
  const token = process.env['ONBOARDING_TOKEN'];
  if (!url || !token)
    throw new OnboardingError(503, 'unavailable', 'Sign-in with a wallet is off.');
  const ip = await clientIp();
  const response = await fetch(new URL(path, url), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.body !== undefined && { 'content-type': 'application/json' }),
      ...(options.session && { 'x-developer-session': options.session }),
      ...(ip && { 'x-client-ip': ip }),
    },
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    cache: 'no-store',
  });
  const body = (await response.json().catch(() => ({}))) as {
    error?: { code: string; message: string };
  };
  if (!response.ok) {
    throw new OnboardingError(
      response.status,
      body.error?.code ?? 'internal',
      body.error?.message ?? 'Onboarding did not answer.',
    );
  }
  return body as T;
}

export const challenge = (address: string) =>
  call<{ nonce: string; message: string; expires_at: string }>('POST', '/v1/sign-in/challenge', {
    body: { address },
  });

export const signIn = (body: { nonce: string; signature: string; invitation: string | null }) =>
  call<{
    session: string;
    expires_at: string;
    developer: { id: string; address: string };
    created: boolean;
    admin: boolean;
  }>('POST', '/v1/sign-in', { body });

/** From the public form: somebody asks for an invitation code. */
export const requestAccess = (body: {
  name: string;
  email: string;
  project: string;
  address: string | null;
}) => call<{ received: true }>('POST', '/v1/access-requests', { body });

export interface AccessRequest {
  id: string;
  name: string;
  email: string;
  project: string;
  address: string | null;
  created_at: string;
  decision: 'approved' | 'declined' | null;
  decided_at: string | null;
}

/**
 * Onboarding, as the developer who is signed in. Without one, or once onboarding no longer knows
 * them, to the sign-in page.
 */
export async function asDeveloper() {
  const developer = await developerSession();
  if (!developer) redirect('/login');
  const { session } = developer;
  const as =
    <T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, timeoutMs?: number) =>
    async (body?: unknown): Promise<T> => {
      try {
        return await call<T>(method, path, {
          session,
          ...(body !== undefined && { body }),
          ...(timeoutMs && { timeoutMs }),
        });
      } catch (error) {
        if (error instanceof OnboardingError && error.status === 401) {
          await endSession().catch(() => {});
          redirect('/login');
        }
        throw error;
      }
    };
  const business = (id: string) => `/v1/businesses/${encodeURIComponent(id)}`;
  return {
    address: developer.address,
    businesses: as<{ data: Business[] }>('GET', '/v1/businesses'),
    createBusiness: (name: string) => as<BusinessDetails>('POST', '/v1/businesses')({ name }),
    business: (id: string) => as<BusinessDetails>('GET', business(id))(),
    keys: (id: string) => as<{ data: Key[] }>('GET', `${business(id)}/keys`)(),
    createKey: (id: string, body: { name: string; scopes: string[]; expires_in_days?: number }) =>
      as<{ id: string; key: string }>('POST', `${business(id)}/keys`)(body),
    revokeKey: (id: string, key: string) =>
      as<{ revoked: boolean }>('DELETE', `${business(id)}/keys/${encodeURIComponent(key)}`)(),
    dashboardKey: (id: string) =>
      as<{ key: string; expires_at: string }>('POST', `${business(id)}/dashboard-key`)(),
    setWebhook: (id: string, url: string | null) =>
      as<{ url: string | null; secret: string }>('PUT', `${business(id)}/webhook`)({ url }),
    accessRequests: (decided = false) =>
      as<{ data: AccessRequest[] }>(
        'GET',
        `/v1/admin/access-requests${decided ? '?status=decided' : ''}`,
      )(),
    decideRequest: (id: string, approve: boolean) =>
      as<AccessRequest & { code?: string; code_expires_at?: string }>(
        'POST',
        `/v1/admin/access-requests/${encodeURIComponent(id)}/${approve ? 'approve' : 'decline'}`,
      )({}),
    rotateWebhook: (id: string) =>
      as<{ secret: string }>('POST', `${business(id)}/webhook/rotate`)({}),
  };
}
