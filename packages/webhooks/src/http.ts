import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * Cloud metadata services and other link-local addresses. Nothing that receives
 * webhooks lives there, and credentials do.
 */
const FORBIDDEN = new BlockList();
FORBIDDEN.addSubnet('169.254.0.0', 16, 'ipv4');
FORBIDDEN.addSubnet('0.0.0.0', 8, 'ipv4');
FORBIDDEN.addSubnet('fe80::', 10, 'ipv6');
FORBIDDEN.addAddress('fd00:ec2::254', 'ipv6');
FORBIDDEN.addAddress('::', 'ipv6');

export class ForbiddenTargetError extends Error {
  override readonly name = 'ForbiddenTargetError';
}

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

function checkAddress(address: string): void {
  const version = isIP(address);
  if (version === 0) throw new ForbiddenTargetError(`not an address: ${address}`);
  // ::ffff:169.254.169.254 is matched by the IPv4 rules.
  if (FORBIDDEN.check(address, version === 6 ? 'ipv6' : 'ipv4')) {
    throw new ForbiddenTargetError(`${address} is not allowed`);
  }
}

/**
 * Checks the address that is actually connected to. Checking the name beforehand would
 * not do: it can resolve to something else a moment later.
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    try {
      for (const { address } of addresses) checkAddress(address);
    } catch (forbidden) {
      return callback(forbidden as Error, '', 0);
    }
    if (options.all) {
      (callback as (e: null, a: typeof addresses) => void)(null, addresses);
    } else {
      callback(null, addresses[0]!.address, addresses[0]!.family);
    }
  });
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
    request.end(params.body);
  });
}
