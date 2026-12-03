import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const state = vi.hoisted(() => ({ host: 'localhost:3000' }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: state.host }) }));

const { keySignInAllowed } = await import('./sign-in.js');

afterEach(() => {
  delete process.env['DASHBOARD_KEY_SIGN_IN'];
});

describe('signing in with an API key', () => {
  it('is allowed anywhere, unless the dashboard says otherwise', async () => {
    state.host = 'dashboard.example.com';
    expect(await keySignInAllowed()).toBe(true);
    process.env['DASHBOARD_KEY_SIGN_IN'] = ' ';
    expect(await keySignInAllowed()).toBe(true);
  });

  it.each([
    ['localhost:3000', true],
    ['LOCALHOST', true],
    ['127.0.0.1:3002', true],
    ['[::1]:3000', true],
    ['dashboard.example.com', false],
    ['localhost.example.com', false],
    ['127.0.0.1.nip.io', false],
    ['', false],
  ])('with "localhost", for %j, is %s', async (host, allowed) => {
    process.env['DASHBOARD_KEY_SIGN_IN'] = 'localhost';
    state.host = host;
    expect(await keySignInAllowed()).toBe(allowed);
  });

  it.each(['off', 'false', 'localhst'])('with %j, is refused everywhere', async (mode) => {
    process.env['DASHBOARD_KEY_SIGN_IN'] = mode;
    state.host = 'localhost:3000';
    expect(await keySignInAllowed()).toBe(false);
  });
});
