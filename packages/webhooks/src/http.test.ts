import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkAddress } from './address.js';
import { checkWebhookUrl, postJson } from './http.js';
import { Names } from './names.js';

describe('an address', () => {
  it.each([
    '169.254.169.254',
    '0.0.0.0',
    '100.100.100.200',
    '168.63.129.16',
    '192.0.0.192',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    'fd00:ec2::254',
    'fd00:ec2::23',
    'fd20:ce::254',
    // The same places, by other names.
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::169.254.169.254',
    '64:ff9b::169.254.169.254',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::a9fe:a9fe',
    '2002:a9fe:a9fe::1',
    'not an address',
  ])('%s is refused', (address) => {
    expect(() => checkAddress(address)).toThrow();
  });

  it.each([
    '8.8.8.8',
    '10.0.0.1',
    '127.0.0.1',
    '192.168.1.1',
    '::1',
    'fd12:3456::1',
    '2606:4700::1111',
    '::ffff:10.0.0.1',
    '64:ff9b::8.8.8.8',
    '2002:0808:0808::1',
  ])('%s is fine', (address) => {
    expect(() => checkAddress(address)).not.toThrow();
  });

  it('cannot hide in a URL', () => {
    for (const host of ['169.254.169.254', '2852039166', '0xa9fea9fe', '[::ffff:a9fe:a9fe]']) {
      expect(() => checkWebhookUrl(`https://${host}/`), host).toThrow('not allowed');
    }
  });
});

describe('a delivery', () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });
  const serve = async (onSocket: (socket: Socket) => void) => {
    const server = createServer();
    server.on('connection', onSocket);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  };
  const post = (url: URL) => postJson(url, { body: '{}', headers: {}, timeoutMs: 500 });

  it.each([
    [
      'switches protocols',
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n',
    ],
    ['hangs up', null],
    ['talks nonsense', 'SSH-2.0-OpenSSH_9.9\r\n'],
    ['only ever says that it goes on', 'HTTP/1.1 100 Continue\r\n\r\n'],
    ['says nothing', ''],
  ])('to somebody who %s ends', async (_, answer) => {
    const url = await serve((socket) => {
      socket.on('error', () => {});
      if (answer === null) socket.destroy();
      else socket.write(answer);
    });
    const started = Date.now();
    await expect(post(url)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('names', () => {
  const address = [{ address: '10.0.0.1', family: 4 }];
  const never = new Promise<never>(() => {});

  it('that hang do not hold up the others', async () => {
    const asked: string[] = [];
    const names = new Names(
      async (name) => {
        asked.push(name);
        return name.startsWith('hang') ? never : address;
      },
      { atOnce: 2, timeoutMs: 50, freshMs: 0 },
    );
    expect(await names.resolve('good.example')).toEqual(address);
    // One endpoint, many deliveries: one lookup.
    const hung = await Promise.allSettled(
      Array.from({ length: 20 }, () => names.resolve('hang.example')),
    );
    expect(hung.every((r) => r.status === 'rejected')).toBe(true);
    expect(asked.filter((n) => n === 'hang.example')).toHaveLength(1);
    expect(await names.resolve('good.example')).toEqual(address);
    // Everything is busy. What was known serves; what was not has to wait.
    await names.resolve('hang2.example').catch(() => {});
    expect(await names.resolve('good.example')).toEqual(address);
    await expect(names.resolve('new.example')).rejects.toThrow('in time');
  });

  it('are asked for again after a while, and errors are not remembered', async () => {
    let answer: () => Promise<typeof address> = () => Promise.reject(new Error('NXDOMAIN'));
    const names = new Names(() => answer(), { freshMs: 1_000, usableMs: 20 });
    await expect(names.resolve('a.example')).rejects.toThrow('NXDOMAIN');
    answer = async () => address;
    expect(await names.resolve('a.example')).toEqual(address);
    answer = async () => [{ address: '10.0.0.2', family: 4 }];
    expect(await names.resolve('a.example')).toEqual(address);
    const stale = new Names(() => answer(), { freshMs: 0, usableMs: 5 });
    await stale.resolve('a.example');
    await new Promise((r) => setTimeout(r, 20));
    answer = () => Promise.reject(new Error('SERVFAIL'));
    await expect(stale.resolve('a.example')).rejects.toThrow('SERVFAIL');
  });

  it('are looked up in turn', async () => {
    let running = 0;
    let most = 0;
    const names = new Names(
      async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 5));
        running -= 1;
        return address;
      },
      { atOnce: 2 },
    );
    await Promise.all(Array.from({ length: 20 }, (_, i) => names.resolve(`n${i}.example`)));
    expect(most).toBe(2);
  });
});
