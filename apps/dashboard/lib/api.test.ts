import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('./session', () => ({ sessionKey: async () => 'mxl_test' }));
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
