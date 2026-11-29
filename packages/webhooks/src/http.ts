import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { checkAddress, ForbiddenTargetError } from './address.js';
import { Names } from './names.js';

export { ForbiddenTargetError } from './address.js';

export interface WebhookPolicy {
  /** Allow plain http, for receivers on a private network. */
  allowHttp?: boolean;
}

export function checkWebhookUrl(text: string, policy: WebhookPolicy = {}): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ForbiddenTargetError('not a URL');
  }
  if (url.protocol !== 'https:' && !(policy.allowHttp && url.protocol === 'http:')) {
    throw new ForbiddenTargetError(`${url.protocol} is not allowed`);
  }
  if (url.username || url.password) throw new ForbiddenTargetError('credentials in URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) checkAddress(host);
  return url;
}

const names = new Names((hostname) => dnsLookup(hostname, { all: true }));

/**
 * Checks the address that is actually connected to. Checking the name beforehand would
 * not do: it can resolve to something else a moment later.
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  names
    .resolve(hostname)
    .then((all) => {
      const addresses = all.filter((a) => !options.family || a.family === options.family);
      for (const { address } of addresses) checkAddress(address);
      const [first] = addresses;
      if (!first) throw new Error(`${hostname} has no address`);
      if (options.all) {
        (callback as (e: null, a: typeof addresses) => void)(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    })
    .catch((error: Error) => callback(error, '', 0));
};

/**
 * POSTs JSON and returns the status. Redirects are not followed, the response body is
 * discarded, and the whole exchange is bounded by `timeoutMs`.
 */
export function postJson(
  url: URL,
  params: { body: string; headers: Record<string, string>; timeoutMs: number },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        lookup: guardedLookup,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(params.body),
          ...params.headers,
        },
        signal: AbortSignal.timeout(params.timeoutMs),
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
        // The status is all that matters; do not wait for an endless body.
        response.once('data', () => response.destroy());
      },
    );
    request.on('error', reject);
    // An answer that switches to another protocol is none, and ends without an error.
    request.on('upgrade', (_, socket) => socket.destroy());
    request.on('close', () => reject(new Error('closed without an answer')));
    request.end(params.body);
  });
}
