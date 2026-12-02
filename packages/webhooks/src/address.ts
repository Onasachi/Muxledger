import { BlockList, isIP } from 'node:net';

/**
 * Cloud metadata services and other addresses where nothing that receives webhooks lives,
 * and credentials do. Private networks are allowed: that is where receivers of a self-hosted
 * deployment are.
 */
const FORBIDDEN = new BlockList();
FORBIDDEN.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local: AWS, Azure, Google, and others
FORBIDDEN.addSubnet('0.0.0.0', 8, 'ipv4');
FORBIDDEN.addAddress('100.100.100.200', 'ipv4'); // Alibaba
FORBIDDEN.addAddress('168.63.129.16', 'ipv4'); // Azure
FORBIDDEN.addAddress('192.0.0.192', 'ipv4'); // Oracle
FORBIDDEN.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
FORBIDDEN.addAddress('255.255.255.255', 'ipv4');
FORBIDDEN.addAddress('::', 'ipv6');
FORBIDDEN.addSubnet('fe80::', 10, 'ipv6'); // link-local
FORBIDDEN.addSubnet('ff00::', 8, 'ipv6'); // multicast
FORBIDDEN.addAddress('fd00:ec2::254', 'ipv6'); // AWS
FORBIDDEN.addAddress('fd00:ec2::23', 'ipv6'); // AWS, containers
FORBIDDEN.addAddress('fd20:ce::254', 'ipv6'); // Google

/**
 * This machine, private networks, and addresses that are nobody's. Receivers of a self-hosted
 * deployment may well be there; those of somebody who only signed in to it may not, or they could
 * reach what the server reaches and the rest of the world does not.
 */
const PRIVATE = new BlockList();
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4'); // this machine
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4'); // Docker's networks among them
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
PRIVATE.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE.addSubnet('192.0.2.0', 24, 'ipv4'); // documentation
PRIVATE.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarks
PRIVATE.addSubnet('198.51.100.0', 24, 'ipv4'); // documentation
PRIVATE.addSubnet('203.0.113.0', 24, 'ipv4'); // documentation
PRIVATE.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6'); // unique local
PRIVATE.addSubnet('fec0::', 10, 'ipv6'); // site-local, from before
PRIVATE.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
PRIVATE.addSubnet('100::', 64, 'ipv6'); // discarded

export class ForbiddenTargetError extends Error {
  override readonly name = 'ForbiddenTargetError';
}

export interface AddressPolicy {
  /** This machine and private networks; allowed unless it says false. */
  allowPrivate?: boolean;
}

export function checkAddress(address: string, policy: AddressPolicy = {}): void {
  const version = isIP(address);
  if (version === 0) throw new ForbiddenTargetError(`not an address: ${address}`);
  const hidden = version === 6 ? embeddedIpv4(address) : null;
  const lists = policy.allowPrivate === false ? [FORBIDDEN, PRIVATE] : [FORBIDDEN];
  for (const list of lists) {
    if (
      list.check(address, version === 6 ? 'ipv6' : 'ipv4') ||
      (hidden !== null && list.check(hidden, 'ipv4'))
    ) {
      throw new ForbiddenTargetError(`${address} is not allowed`);
    }
  }
}

/**
 * Names that only mean something on this machine or its network. Where they lead is checked when
 * it is connected to; saying so early is kinder.
 */
export function isLocalName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return (
    !name.includes('.') ||
    /(^|\.)(localhost|local|internal|lan|home\.arpa|localdomain|intranet|corp|private)$/.test(name)
  );
}

/** The IPv4 address that an IPv6 address leads to, if it is of a kind that does. */
function embeddedIpv4(address: string): string | null {
  const g = groups(address);
  const at = (i: number) => [g[i]! >> 8, g[i]! & 255, g[i + 1]! >> 8, g[i + 1]! & 255].join('.');
  const leading = (...expected: number[]) => expected.every((n, i) => g[i] === n);
  // ::ffff:a.b.c.d and ::a.b.c.d (but ::1 is itself)
  if (leading(0, 0, 0, 0, 0) && (g[5] === 0xffff || (g[5] === 0 && g[6] !== 0))) return at(6);
  // NAT64: 64:ff9b::a.b.c.d and 64:ff9b:1::/48
  if (leading(0x64, 0xff9b, 0, 0, 0, 0) || leading(0x64, 0xff9b, 1)) return at(6);
  // 6to4: 2002:aabb:ccdd::
  if (leading(0x2002)) return at(1);
  return null;
}

/** The eight groups of an IPv6 address. */
function groups(address: string): number[] {
  const bare = address.replace(/%.*$/, '').replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (...m) => {
    const [a, b, c, d] = m.slice(1, 5).map(Number) as [number, number, number, number];
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [head = '', tail] = bare.split('::');
  const parse = (part: string) => (part ? part.split(':').map((h) => Number.parseInt(h, 16)) : []);
  if (tail === undefined) return parse(head);
  const [start, end] = [parse(head), parse(tail)];
  return [...start, ...Array(8 - start.length - end.length).fill(0), ...end];
}
