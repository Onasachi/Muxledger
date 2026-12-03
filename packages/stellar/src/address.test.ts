import { Keypair, StrKey } from '@stellar/stellar-sdk';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decodeMuxedContract,
  encodeMuxedAccount,
  encodeMuxedContract,
  isMuxedContract,
  numberedAddress,
  parseAddress,
  U64_MAX,
} from './address.js';
import { InvalidAddressError } from './errors.js';

const CONTRACT = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const ACCOUNT = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

describe('W addresses', () => {
  // Official vectors from SEP-23.
  it.each([
    [0n, 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC'],
    [2n ** 63n, 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAACWJY'],
  ])('matches the SEP-23 vector for ID %s', (id, address) => {
    expect(encodeMuxedContract(CONTRACT, id)).toBe(address);
    expect(decodeMuxedContract(address)).toEqual({ contractId: CONTRACT, id });
  });

  // Official invalid vectors from SEP-23.
  it.each([
    ['trailing bit', 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWD'],
    ['length 6 mod 8', 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWCA'],
    ['44 bytes', 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAAIOUI'],
    ['algorithm bits', 'W47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAADXHW'],
    ['checksum', 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWA'],
  ])('rejects an invalid address: %s', (_, address) => {
    expect(isMuxedContract(address)).toBe(false);
    expect(() => decodeMuxedContract(address)).toThrow(InvalidAddressError);
    expect(() => parseAddress(address)).toThrow(InvalidAddressError);
  });

  it.each([0n, 1n, 2n ** 53n, 2n ** 53n + 1n, 2n ** 63n - 1n, 2n ** 63n, U64_MAX])(
    'round-trips boundary ID %s',
    (id) => {
      expect(decodeMuxedContract(encodeMuxedContract(CONTRACT, id)).id).toBe(id);
    },
  );

  it('round-trips any u64, injectively', () => {
    const u64 = fc.bigInt({ min: 0n, max: U64_MAX });
    fc.assert(
      fc.property(u64, u64, (a, b) => {
        const [wa, wb] = [encodeMuxedContract(CONTRACT, a), encodeMuxedContract(CONTRACT, b)];
        expect(decodeMuxedContract(wa)).toEqual({ contractId: CONTRACT, id: a });
        expect(wa === wb).toBe(a === b);
      }),
    );
  });

  it.each([-1n, U64_MAX + 1n])('rejects ID %s outside u64', (id) => {
    expect(() => encodeMuxedContract(CONTRACT, id)).toThrow(RangeError);
  });

  it('rejects a base that is not a contract', () => {
    expect(() => encodeMuxedContract(ACCOUNT, 1n)).toThrow(InvalidAddressError);
  });

  it('detects a single mistyped character', () => {
    const address = encodeMuxedContract(CONTRACT, 42n);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: address.length - 1 }),
        fc.constantFrom(...alphabet),
        (i, c) => {
          fc.pre(address[i] !== c);
          expect(isMuxedContract(address.slice(0, i) + c + address.slice(i + 1))).toBe(false);
        },
      ),
    );
  });
});

describe('parseAddress', () => {
  it('recognises every destination kind', () => {
    const w = encodeMuxedContract(CONTRACT, 7n);
    const m = 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK';
    expect(parseAddress(ACCOUNT)).toMatchObject({ kind: 'account', base: ACCOUNT, muxedId: null });
    expect(parseAddress(CONTRACT)).toMatchObject({ kind: 'contract', base: CONTRACT });
    expect(parseAddress(w)).toMatchObject({ kind: 'muxedContract', base: CONTRACT, muxedId: 7n });
    expect(parseAddress(m)).toMatchObject({
      kind: 'muxedAccount',
      base: ACCOUNT,
      muxedId: 2n ** 63n,
    });
  });

  it.each([
    '',
    'hello',
    ACCOUNT.toLowerCase(),
    ` ${ACCOUNT}`,
    // claimable balance and liquidity pool: valid strkeys, invalid destinations
    'BAAD6DBUX6J22DMZOHIEZTEQ64CVCHEDRKWZONFEUL5Q26QD7R76RGR4TU',
    'LA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUPJN',
  ])('rejects %j', (address) => {
    expect(() => parseAddress(address)).toThrow(InvalidAddressError);
  });

  it('rejects a secret seed', () => {
    expect(() => parseAddress(Keypair.random().secret())).toThrow(InvalidAddressError);
  });
});

describe('the address a customer is given', () => {
  it('is their account with their number: W... for a contract, M... for an account', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.bigInt(0n, U64_MAX),
        (raw, id) => {
          const contract = StrKey.encodeContract(Buffer.from(raw));
          const account = StrKey.encodeEd25519PublicKey(Buffer.from(raw));
          const w = numberedAddress(contract, id);
          const m = numberedAddress(account, id);
          expect(w).toMatch(/^W/);
          expect(m).toMatch(/^M/);
          expect(parseAddress(w)).toMatchObject({
            kind: 'muxedContract',
            base: contract,
            muxedId: id,
          });
          expect(parseAddress(m)).toMatchObject({
            kind: 'muxedAccount',
            base: account,
            muxedId: id,
          });
          expect(encodeMuxedAccount(account, id)).toBe(m);
        },
      ),
    );
  });

  it('refuses what is not an account, or a number out of range', () => {
    const account = Keypair.random().publicKey();
    expect(() => encodeMuxedAccount('GNOPE', 1n)).toThrow(InvalidAddressError);
    expect(() => encodeMuxedAccount(account, -1n)).toThrow(RangeError);
    expect(() => encodeMuxedAccount(account, U64_MAX + 1n)).toThrow(RangeError);
  });
});
