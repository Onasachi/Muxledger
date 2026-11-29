import { Address, type xdr } from '@stellar/stellar-sdk';

export type TokenEventType = 'transfer' | 'mint' | 'burn' | 'clawback';

/** A decoded token event (SEP-41 / CAP-67). Addresses are always base addresses. */
export interface TokenEvent {
  type: TokenEventType;
  /** Null for `mint`. */
  from: string | null;
  /** Null for `burn` and `clawback`. */
  to: string | null;
  amount: bigint;
  /** The 64-bit destination ID, if the destination was muxed. */
  toMuxedId: bigint | null;
  /**
   * True when the event carries a `to_muxed_id` that is not a u64. CAP-67 derives
   * such IDs from text and hash memos of classic payments, which can only go to
   * accounts, so one on a contract destination identifies nobody.
   */
  hasUnusableMuxedId: boolean;
  /** SEP-11 asset topic, which only Stellar Asset Contracts emit. */
  asset: string | null;
}

export type DecodeResult = { ok: true; event: TokenEvent } | { ok: false; reason: string };

const TYPES = new Set<string>(['transfer', 'mint', 'burn', 'clawback']);

/**
 * Decodes the topics and data of a contract event.
 *
 * Never throws. Any contract can emit any bytes under these topics, so hostile
 * input is a normal input here, not an exception.
 */
export function decodeTokenEvent(topics: xdr.ScVal[], data: xdr.ScVal): DecodeResult {
  try {
    return decode(topics, data);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function decode(topics: xdr.ScVal[], data: xdr.ScVal): DecodeResult {
  const head = topics[0];
  if (head?.type !== 'scvSymbol') return { ok: false, reason: 'first topic is not a symbol' };
  const type = head.sym.toString();
  if (!TYPES.has(type)) return { ok: false, reason: `not a token event: ${type}` };

  const parties = type === 'transfer' ? 2 : 1;
  if (topics.length < 1 + parties) return { ok: false, reason: `${type} is missing topics` };

  const addresses = topics.slice(1, 1 + parties).map(addressOf);
  if (addresses.some((a) => a === null)) {
    return { ok: false, reason: `${type} has a non-address party` };
  }
  const assetTopic = topics[1 + parties];
  const payload = decodePayload(data);
  if (!payload.ok) return payload;

  const first = addresses[0]!;
  return {
    ok: true,
    event: {
      type: type as TokenEventType,
      from: type === 'mint' ? null : first,
      to: type === 'mint' ? first : type === 'transfer' ? addresses[1]! : null,
      amount: payload.amount,
      toMuxedId: payload.toMuxedId,
      hasUnusableMuxedId: payload.hasUnusableMuxedId,
      asset: assetTopic?.type === 'scvString' ? assetTopic.str.toString() : null,
    },
  };
}

function addressOf(value: xdr.ScVal): string | null {
  return value.type === 'scvAddress' ? Address.fromScVal(value).toString() : null;
}

type Payload =
  | { ok: true; amount: bigint; toMuxedId: bigint | null; hasUnusableMuxedId: boolean }
  | { ok: false; reason: string };

/**
 * Data is a bare `i128` amount for a plain destination, or a map with `amount` and
 * `to_muxed_id` for a muxed one. Unknown map keys are allowed (SEP-41), duplicate
 * ones are not: the host cannot produce them, so they mean a forged event.
 */
function decodePayload(data: xdr.ScVal): Payload {
  if (data.type === 'scvI128') {
    return { ok: true, amount: i128(data), toMuxedId: null, hasUnusableMuxedId: false };
  }
  if (data.type !== 'scvMap' || !data.map) {
    return { ok: false, reason: `unexpected data type ${data.type}` };
  }

  const fields = new Map<string, xdr.ScVal>();
  for (const { key, val } of data.map) {
    if (key.type !== 'scvSymbol') continue;
    const name = key.sym.toString();
    if (fields.has(name)) return { ok: false, reason: `duplicate data key ${name}` };
    fields.set(name, val);
  }

  const amount = fields.get('amount');
  if (amount?.type !== 'scvI128') return { ok: false, reason: 'data map has no i128 amount' };

  const id = fields.get('to_muxed_id');
  const isU64 = id?.type === 'scvU64';
  return {
    ok: true,
    amount: i128(amount),
    toMuxedId: isU64 ? id.u64 : null,
    hasUnusableMuxedId: id !== undefined && id.type !== 'scvVoid' && !isU64,
  };
}

function i128(value: Extract<xdr.ScVal, { type: 'scvI128' }>): bigint {
  return (value.i128.hi << 64n) | value.i128.lo;
}
