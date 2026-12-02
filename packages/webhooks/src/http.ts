import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { checkAddress, ForbiddenTargetError, isLocalName } from './address.js';
import { Names } from './names.js';

export { ForbiddenTargetError } from './address.js';

export interface WebhookPolicy {
  /** Allow plain http, for receivers on a private network. */
  allowHttp?: boolean;
  /**
   * Allow this machine and private networks, where the receivers of a self-hosted deployment
   * are (the default). Say false on a server where people who only signed in set webhooks.
   */
  allowPrivate?: boolean;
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
  if (isIP(host)) checkAddress(host, policy);
  else if (policy.allowPrivate === false && isLocalName(host)) {
    throw new ForbiddenTargetError(`${host} is not allowed: it is a name on a private network`);
  }
  return url;
}

const names = new Names((hostname) => dnsLookup(hostname, { all: true }));

/**
 * Checks the address that is actually connected to. Checking the name beforehand would
 * not do: it can resolve to something else a moment later.
 */
const guardedLookup =
  (policy: WebhookPolicy): LookupFunction =>
  (hostname, options, callback) => {
    names
      .resolve(hostname)
      .then((all) => {
        const addresses = all.filter((a) => !options.family || a.family === options.family);
        for (const { address } of addresses) checkAddress(address, policy);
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
 * Where a webhook URL leads now. Refused if that is somewhere the policy does not allow, or
 * nowhere. Said when the URL is set, to whoever sets it; deliveries check again, for the address
 * that they connect to.
 */
export async function checkWebhookTarget(url: URL, policy: WebhookPolicy = {}): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return checkAddress(host, policy);
  const addresses = await names.resolve(host).catch(() => []);
  if (addresses.length === 0) throw new ForbiddenTargetError(`${host} has no address`);
  for (const { address } of addresses) checkAddress(address, policy);
}

/**
 * POSTs JSON and returns the status. Redirects are not followed, the response body is
 * discarded, and the whole exchange is bounded by `timeoutMs`.
 */
export function postJson(
  url: URL,
  params: {
    body: string;
    headers: Record<string, string>;
    timeoutMs: number;
    /** Where it may go. (Plain http is a matter of the URL, which is checked before.) */
    policy?: WebhookPolicy;
  },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        lookup: guardedLookup(params.policy ?? {}),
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
