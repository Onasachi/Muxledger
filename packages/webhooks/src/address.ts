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

export class ForbiddenTargetError extends Error {
  override readonly name = 'ForbiddenTargetError';
}

export function checkAddress(address: string): void {
  const version = isIP(address);
  if (version === 0) throw new ForbiddenTargetError(`not an address: ${address}`);
  const hidden = version === 6 ? embeddedIpv4(address) : null;
  if (
    FORBIDDEN.check(address, version === 6 ? 'ipv6' : 'ipv4') ||
    (hidden !== null && FORBIDDEN.check(hidden, 'ipv4'))
  ) {
    throw new ForbiddenTargetError(`${address} is not allowed`);
  }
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
