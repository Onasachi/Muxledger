import { Account, MuxedAccount, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { newMuxedId, newSlug, payAddress, SLUG } from './links.js';

describe('a link’s address', () => {
  it('is W... for a contract account and M... for a classic one, with the number in it', () => {
    const contract = StrKey.encodeContract(Buffer.alloc(32, 3));
    const w = payAddress(contract, 123_456_789n);
    expect(w).toMatch(/^W[A-Z2-7]{68}$/);
    expect(payAddress(contract, 123_456_789n)).toBe(w);
    expect(payAddress(contract, 123_456_790n)).not.toBe(w);

    const account = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
    const m = payAddress(account, 7n);
    expect(m).toBe(new MuxedAccount(new Account(account, '0'), '7').accountId());
    expect(MuxedAccount.fromAddress(m, '0').id()).toBe('7');
  });

  it('cannot be made for an address that is already numbered', () => {
    const contract = StrKey.encodeContract(Buffer.alloc(32, 3));
    expect(() => payAddress(payAddress(contract, 1n), 2n)).toThrow();
  });
});

describe('a link’s number', () => {
  it('is never 0 and never one that is taken', () => {
    const draws = [0n, 5n, 9n].map((n) => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64BE(n);
      return b;
    });
    const random = () => draws.shift()!;
    expect(newMuxedId(new Set([5n]), random)).toBe(9n);
  });

  it('fills 64 bits', () => {
    expect(newMuxedId(new Set(), () => Buffer.alloc(8, 0xff))).toBe(2n ** 64n - 1n);
  });
});

describe('a link’s name', () => {
  it('has 12 letters and digits that are not easily mistaken', () => {
    for (let i = 0; i < 200; i++) expect(newSlug()).toMatch(SLUG);
    expect(new Set(Array.from({ length: 200 }, () => newSlug())).size).toBe(200);
    expect(SLUG.test('l1o0abcdefgh')).toBe(false);
  });
});
