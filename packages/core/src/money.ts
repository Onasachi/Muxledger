import { LedgerError } from './errors.js';

/** Largest amount a token contract can express. */
export const I128_MAX = 2n ** 127n - 1n;

/**
 * Parses an amount in the asset's smallest unit.
 *
 * Only a plain decimal integer string is accepted. JSON numbers lose precision above
 * 2^53, and "12.5", "1e7" or "0x10" invite a disagreement about units.
 */
export function parseAmount(text: unknown, field = 'amount'): bigint {
  const amount = parseNonNegative(text, field);
  if (amount === 0n) throw new LedgerError('invalid_amount', `${field} must be positive`);
  return amount;
}

export function parseNonNegative(text: unknown, field: string): bigint {
  if (typeof text !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(text)) {
    throw new LedgerError(
      'invalid_amount',
      `${field} must be a string of digits in the asset's smallest unit`,
    );
  }
  const amount = BigInt(text);
  if (amount > I128_MAX) throw new LedgerError('invalid_amount', `${field} is too large`);
  return amount;
}
