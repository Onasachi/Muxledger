import { AsyncLocalStorage } from 'node:async_hooks';
import { MuxLedger } from '@muxledger/sdk';
import type { Config } from './config.js';
import type { Journal } from './journal.js';

const acting = new AsyncLocalStorage<string>();

/** Whatever is asked of MuxLedger in here, is asked for this user, and shown to them. */
export const onBehalfOf = <T>(userId: string, fn: () => Promise<T>): Promise<T> =>
  acting.run(userId, fn);

/** The client, which writes down what it asks and what it is told. Not the key. */
export function connect(config: Config, journal: Journal): MuxLedger {
  return new MuxLedger({
    baseUrl: config.muxledgerUrl,
    apiKey: config.apiKey,
    fetch: async (input, init) => {
      const userId = acting.getStore();
      const started = performance.now();
      const write = (status: number | null, response: unknown) => {
        if (userId === undefined) return;
        const url = new URL(String(input));
        journal.add(userId, {
          kind: 'call',
          title: `${init?.method ?? 'GET'} ${url.pathname}${url.search}`,
          status,
          ms: Math.round(performance.now() - started),
          request: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          response,
        });
      };
      try {
        const response = await fetch(input, init);
        write(
          response.status,
          await response
            .clone()
            .json()
            .catch(() => null),
        );
        return response;
      } catch (error) {
        write(null, error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  });
}
