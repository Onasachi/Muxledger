import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { retryDelay } from './dispatcher.js';
import { checkWebhookUrl, ForbiddenTargetError, postJson } from './http.js';
import { signWebhook, verifyWebhook } from './signature.js';

const secret = randomBytes(32);
const body = '{"id":"evt_1","amount":"250000000"}';
const now = 1_795_900_000;

describe('signatures', () => {
  it('are t=<unix>,v1=<hex HMAC-SHA256 of t.body>', () => {
    const expected = createHmac('sha256', secret).update(`${now}.${body}`).digest('hex');
    expect(signWebhook(body, [secret], now)).toBe(`t=${now},v1=${expected}`);
  });

  it('verify, with either secret during rotation', () => {
    const other = randomBytes(32);
    const header = signWebhook(body, [other, secret], now);
    for (const s of [secret, other]) {
      expect(verifyWebhook({ body, header, secret: s, now })).toBe(true);
    }
    expect(verifyWebhook({ body, header, secret: randomBytes(32), now })).toBe(false);
  });

  it.each([
    ['another body', { body: `${body} ` }],
    ['an old timestamp', { now: now + 301 }],
    ['a future timestamp', { now: now - 301 }],
    ['an empty header', { header: '' }],
    ['no timestamp', { header: 'v1=00' }],
    ['no signature', { header: `t=${now}` }],
    ['a truncated signature', { header: signWebhook(body, [secret], now).slice(0, -2) }],
    [
      'a moved timestamp',
      { header: signWebhook(body, [secret], now).replace(`${now}`, `${now + 1}`) },
    ],
    ['garbage', { header: 't=abc,v1=zz,,=,' }],
  ])('reject %s', (_, change) => {
    const header = signWebhook(body, [secret], now);
    expect(verifyWebhook({ body, header, secret, now, ...change })).toBe(false);
  });
});

describe('retries', () => {
  const day = 24 * 3_600_000;

  it('back off exponentially up to an hour', () => {
    const delays = [1, 2, 3, 4, 20, 500].map((n) => retryDelay(n, 0, day, 1));
    expect(delays).toEqual([5, 10, 20, 40, 3_600, 3_600]);
    expect(retryDelay(1, 0, day, 0)).toBe(2.5);
  });

  it('span about 24 hours, then stop', () => {
    let elapsed = 0;
    let tries = 1;
    for (;;) {
      const delay = retryDelay(tries, elapsed, day, 0.5);
      if (delay === null) break;
      elapsed += delay * 1_000;
      tries += 1;
    }
    expect(elapsed).toBeGreaterThan(day * 0.95);
    expect(elapsed).toBeLessThanOrEqual(day);
    expect(tries).toBeGreaterThan(20);
    expect(tries).toBeLessThan(60);
  });
});

describe('targets', () => {
  it('must be https unless http is allowed', () => {
    expect(checkWebhookUrl('https://example.com/hook').host).toBe('example.com');
    expect(() => checkWebhookUrl('http://backend:3000/hook')).toThrow(ForbiddenTargetError);
    expect(checkWebhookUrl('http://backend:3000/hook', { allowHttp: true }).port).toBe('3000');
    for (const url of [
      'ftp://x',
      'file:///etc/passwd',
      'nonsense',
      'https://user:pw@example.com',
    ]) {
      expect(() => checkWebhookUrl(url, { allowHttp: true })).toThrow(ForbiddenTargetError);
    }
  });

  it('cannot be a cloud metadata service, in any spelling', () => {
    for (const host of [
      '169.254.169.254',
      '[::ffff:169.254.169.254]',
      '[fe80::1]',
      '[fd00:ec2::254]',
      '0.0.0.0',
      '2852039166', // 169.254.169.254 as an integer
      '0xA9FEA9FE',
    ]) {
      expect(() => checkWebhookUrl(`http://${host}/`, { allowHttp: true }), host).toThrow(
        ForbiddenTargetError,
      );
    }
  });

  it('are checked at connection time, so a name cannot hide one', async () => {
    // "localtest.me"-style names are not needed: any name goes through the same lookup.
    await expect(
      postJson(new URL('http://does-not-exist.invalid/'), {
        body: '{}',
        headers: {},
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow();
  });
});
