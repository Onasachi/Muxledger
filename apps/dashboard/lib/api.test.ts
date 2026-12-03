import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
/** Who is signed in, and whether API keys may sign in here. */
const state = vi.hoisted(() => ({
  session: null as { apiKey?: string; developer?: { session: string; address: string } } | null,
  keysAllowed: true,
}));
vi.mock('./session', () => ({ currentSession: async () => state.session }));
vi.mock('./sign-in', () => ({ keySignInAllowed: async () => state.keysAllowed }));
vi.mock('next/navigation', () => {
  class Redirect extends Error {}
  return {
    redirect: (to: string) => {
      throw new Redirect(`redirect ${to}`);
    },
    unstable_rethrow: (error: unknown) => {
      if (error instanceof Redirect) throw error;
    },
  };
});

const { ActionError, attempt } = await import('./api.js');

let status: () => Response;
beforeEach(() => {
  state.session = { apiKey: 'mxl_test' };
  state.keysAllowed = true;
  process.env['MUXLEDGER_API_URL'] = 'http://api.invalid';
  const tenant = { tenant_id: 'tenant-b', name: 'Beta', account: 'C' };
  status = () => Response.json({ tenant });
  vi.stubGlobal('fetch', async () => status());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const form = (tenant?: string) => {
  const data = new FormData();
  if (tenant) data.set('tenant', tenant);
  return data;
};

describe('a form', () => {
  it.each([['tenant-a'], [undefined]])(
    'of %s does nothing once another business is signed in',
    async (tenant) => {
      const run = vi.fn(async () => 'done');
      expect(await attempt(form(tenant), run)).toEqual({
        error: 'You are signed in to Beta now. Reload this page first.',
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('of the business that is signed in does what it says', async () => {
    expect(await attempt(form('tenant-b'), async () => 'done')).toEqual({ ok: 'done' });
    const refused = async () => {
      throw new ActionError('no');
    };
    expect(await attempt(form('tenant-b'), refused)).toEqual({ error: 'no' });
  });

  it('leads to the sign-in page when the key no longer works', async () => {
    status = () =>
      Response.json({ error: { code: 'unauthorized', message: 'x' } }, { status: 401 });
    await expect(attempt(form('tenant-b'), async () => 'done')).rejects.toThrow('redirect /login');
  });
});

describe('the API key of a session', () => {
  const developer = { session: 's', address: 'G' };

  it('is not used where API keys may not sign in, unless a developer was given it', async () => {
    state.keysAllowed = false;
    await expect(attempt(form('tenant-b'), async () => 'done')).rejects.toThrow('redirect /login');
    state.session = { apiKey: 'mxl_test', developer };
    expect(await attempt(form('tenant-b'), async () => 'done')).toEqual({ ok: 'done' });
  });

  it('of nobody sends a developer to their businesses, and anybody else to sign in', async () => {
    state.session = { developer };
    await expect(attempt(form('tenant-b'), async () => 'done')).rejects.toThrow(
      'redirect /businesses',
    );
    state.session = null;
    await expect(attempt(form('tenant-b'), async () => 'done')).rejects.toThrow('redirect /login');
  });
});
