import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { RpcError, RpcTransportError } from './errors.js';
import { Alarm, isTransient, sleep, withRetry } from './retry.js';

describe('withRetry', () => {
  const fast = { baseMs: 1, maxMs: 2 };

  it('repeats transient failures only', async () => {
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls < 3) throw new RpcTransportError('m', 'reset');
      return 'ok';
    };
    expect(await withRetry(flaky, fast)).toBe('ok');
    expect(calls).toBe(3);

    calls = 0;
    const refused = async () => {
      calls += 1;
      throw new RpcError('m', -32602, 'bad params');
    };
    await expect(withRetry(refused, fast)).rejects.toThrow('bad params');
    expect(calls).toBe(1);
  });

  it('knows which RPC errors are worth another try', () => {
    expect(isTransient(new RpcError('m', -32004, 'preflight queue full'))).toBe(true);
    expect(isTransient(new RpcError('m', -32600, 'range'))).toBe(false);
    expect(isTransient(new Error('x'))).toBe(false);
  });
});

describe('Alarm', () => {
  const elapsed = async (run: () => Promise<void>) => {
    const start = Date.now();
    await run();
    return Date.now() - start;
  };

  it('waits, can be rung, and can be aborted', async () => {
    const alarm = new Alarm();
    expect(await elapsed(() => alarm.wait(30))).toBeGreaterThanOrEqual(25);
    setTimeout(() => alarm.ring(), 5);
    expect(await elapsed(() => alarm.wait(5_000))).toBeLessThan(1_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    expect(await elapsed(() => alarm.wait(5_000, controller.signal))).toBeLessThan(1_000);
    expect(await elapsed(() => alarm.wait(5_000, controller.signal))).toBeLessThan(1_000);
  });

  it('remembers a ring that nobody was waiting for, once', async () => {
    const alarm = new Alarm();
    alarm.ring();
    alarm.ring();
    expect(await elapsed(() => alarm.wait(5_000))).toBeLessThan(1_000);
    expect(await elapsed(() => alarm.wait(30))).toBeGreaterThanOrEqual(25);
  });

  it('leaves no listeners behind', async () => {
    const { signal } = new AbortController();
    const alarm = new Alarm();
    for (let i = 0; i < 50; i++) {
      alarm.ring();
      await alarm.wait(60_000, signal);
      await sleep(0, signal);
    }
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });
});
