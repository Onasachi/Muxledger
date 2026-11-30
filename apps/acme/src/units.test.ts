import { describe, expect, it } from 'vitest';
import { formatAmount, parseAmount } from './units.js';

describe('amounts', () => {
  it('understands what people type, and nothing else', () => {
    expect(parseAmount('2.5')).toBe(25_000_000n);
    expect(parseAmount(' 10 ')).toBe(100_000_000n);
    expect(parseAmount('0.0000001')).toBe(1n);
    expect(parseAmount('999999999999')).toBe(9_999_999_999_990_000_000n);
    for (const no of ['', '0', '0.0', '-1', '1e3', '1,5', '.5', '5.', '0.00000001', '1 000', 'x']) {
      expect(parseAmount(no), no).toBeNull();
    }
  });

  it('says them for people', () => {
    expect(formatAmount(25_000_000n)).toBe('2.50');
    expect(formatAmount('1')).toBe('0.0000001');
    expect(formatAmount(0n)).toBe('0.00');
    expect(formatAmount(-12_345_670_000_000n)).toBe('-1,234,567.00');
    expect(formatAmount('10000001')).toBe('1.0000001');
  });
});
