import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeMuxedContract, U64_MAX } from './address.js';
import { decodeTokenEvent } from './token-event.js';

const POOL = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const SENDER = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const ASSET = `USDC:${SENDER}`;

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const str = (s: string) => xdr.ScVal.scvString(s);
const addr = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const map = (...entries: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(entries.map(([k, val]) => new xdr.ScMapEntry({ key: sym(k), val })));

const transferTopics = [sym('transfer'), addr(SENDER), addr(POOL), str(ASSET)];

function decoded(topics: xdr.ScVal[], data: xdr.ScVal) {
  const result = decodeTokenEvent(topics, data);
  if (!result.ok) throw new Error(result.reason);
  return result.event;
}

describe('decodeTokenEvent', () => {
  it('decodes a transfer to a plain address', () => {
    expect(decoded(transferTopics, i128(250n))).toEqual({
      type: 'transfer',
      from: SENDER,
      to: POOL,
      amount: 250n,
      toMuxedId: null,
      hasUnusableMuxedId: false,
      asset: ASSET,
    });
  });

  it.each([0n, 1n, 2n ** 53n, 2n ** 53n + 1n, U64_MAX])(
    'decodes a transfer to a muxed contract with ID %s exactly',
    (id) => {
      const event = decoded(transferTopics, map(['amount', i128(250n)], ['to_muxed_id', u64(id)]));
      expect(event).toMatchObject({ to: POOL, amount: 250n, toMuxedId: id });
    },
  );

  it('decodes mint, which the SAC emits instead of transfer when the issuer pays', () => {
    const event = decoded(
      [sym('mint'), addr(POOL), str(ASSET)],
      map(['amount', i128(5n)], ['to_muxed_id', u64(9n)]),
    );
    expect(event).toMatchObject({ type: 'mint', from: null, to: POOL, toMuxedId: 9n });
  });

  it.each(['burn', 'clawback'] as const)('decodes %s', (type) => {
    expect(decoded([sym(type), addr(POOL), str(ASSET)], i128(3n))).toMatchObject({
      type,
      from: POOL,
      to: null,
      amount: 3n,
    });
  });

  it('decodes SEP-41 tokens, which have no asset topic', () => {
    expect(decoded(transferTopics.slice(0, 3), i128(1n)).asset).toBeNull();
  });

  it('decodes i128 extremes', () => {
    for (const n of [0n, -1n, 2n ** 127n - 1n, -(2n ** 127n), 2n ** 64n]) {
      expect(decoded(transferTopics, i128(n)).amount).toBe(n);
    }
  });

  it('flags memo-style IDs as unusable instead of guessing a number', () => {
    for (const id of [str('12345'), xdr.ScVal.scvBytes(new Uint8Array(32))]) {
      expect(decoded(transferTopics, map(['amount', i128(1n)], ['to_muxed_id', id]))).toMatchObject(
        { toMuxedId: null, hasUnusableMuxedId: true },
      );
    }
  });

  it('tolerates unknown map keys', () => {
    const data = map(['amount', i128(1n)], ['extra', u64(1n)], ['to_muxed_id', u64(2n)]);
    expect(decoded(transferTopics, data).toMuxedId).toBe(2n);
  });

  it.each<[string, xdr.ScVal[], xdr.ScVal]>([
    ['no topics', [], i128(1n)],
    ['another event', [sym('approve'), addr(SENDER), addr(POOL)], i128(1n)],
    ['string head', [str('transfer'), addr(SENDER), addr(POOL)], i128(1n)],
    ['missing to', [sym('transfer'), addr(SENDER)], i128(1n)],
    ['non-address to', [sym('transfer'), addr(SENDER), str('x')], i128(1n)],
    ['u64 amount', transferTopics, u64(1n)],
    ['void data', transferTopics, xdr.ScVal.scvVoid()],
    ['map without amount', transferTopics, map(['to_muxed_id', u64(1n)])],
    ['map with u64 amount', transferTopics, map(['amount', u64(1n)])],
    ['duplicate amount', transferTopics, map(['amount', i128(1n)], ['amount', i128(9n)])],
    [
      'duplicate ID',
      transferTopics,
      map(['amount', i128(1n)], ['to_muxed_id', u64(1n)], ['to_muxed_id', u64(2n)]),
    ],
  ])('refuses %s', (_, topics, data) => {
    expect(decodeTokenEvent(topics, data).ok).toBe(false);
  });

  it('never throws on hostile values', () => {
    const scval: fc.Arbitrary<xdr.ScVal> = fc.letrec<{ v: xdr.ScVal }>((tie) => ({
      v: fc.oneof(
        { maxDepth: 3 },
        fc.constant(xdr.ScVal.scvVoid()),
        fc.boolean().map((b) => xdr.ScVal.scvBool(b)),
        fc.bigInt({ min: 0n, max: U64_MAX }).map(u64),
        fc.bigInt({ min: -(2n ** 127n), max: 2n ** 127n - 1n }).map(i128),
        fc.constantFrom('transfer', 'mint', 'amount', 'to_muxed_id', 'x').map(sym),
        fc.string({ maxLength: 12 }).map(str),
        fc.uint8Array({ maxLength: 40 }).map((b) => xdr.ScVal.scvBytes(b)),
        fc.constantFrom(POOL, SENDER, encodeMuxedContract(POOL, 3n)).map(addr),
        fc.array(tie('v'), { maxLength: 3 }).map((a) => xdr.ScVal.scvVec(a)),
        fc
          .array(fc.tuple(tie('v'), tie('v')), { maxLength: 4 })
          .map((a) => xdr.ScVal.scvMap(a.map(([key, val]) => new xdr.ScMapEntry({ key, val })))),
      ),
    })).v;
    fc.assert(
      fc.property(fc.array(scval, { maxLength: 5 }), scval, (topics, data) => {
        const result = decodeTokenEvent(topics, data);
        if (result.ok) expect(typeof result.event.amount).toBe('bigint');
      }),
      { numRuns: 2_000 },
    );
  });
});
