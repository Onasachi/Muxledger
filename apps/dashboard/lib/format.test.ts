import { describe, expect, it } from 'vitest';
import { formatAmount, parseUnits } from './format.js';

describe('an amount that somebody typed', () => {
  it.each([
    ['1', '10000000'],
    ['1.5', '15000000'],
    ['0.0000001', '1'],
    [' 12.50 ', '125000000'],
    ['1,250.50', '12505000000'],
    ['1,250,000', '12500000000000'],
    ['1,250,000.5', '12500005000000'],
    // Decimal commas: no group of thousands has one or two digits.
    ['1,5', '15000000'],
    ['1,50', '15000000'],
    ['1250,50', '12505000000'],
    [(2n ** 127n - 1n).toString().replace(/(\d{7})$/, '.$1'), (2n ** 127n - 1n).toString()],
  ])('%s is %s', (typed, units) => {
    expect(parseUnits(typed, 7)).toBe(units);
  });

  it.each([
    '1,500', // 1500 or 1.5?
    '1.500,50',
    '1,2,3',
    '12,34,567',
    '1 000',
    '',
    '.5',
    '1.',
    '0',
    '0.00',
    '-1',
    '+1',
    '1e3',
    '0x10',
    'Infinity',
    '1.00000001', // more digits than the asset has
    '١٢',
    (2n ** 127n).toString(),
    '9'.repeat(61),
  ])('%s is not accepted', (typed) => {
    expect(parseUnits(typed, 7)).toBeNull();
  });

  it('is refused quickly, however long it is', () => {
    const started = performance.now();
    expect(parseUnits('9'.repeat(1_000_000), 7)).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('reads back as it was meant', () => {
    for (const typed of ['1250.5', '1,250.50', '1250,50']) {
      expect(formatAmount(parseUnits(typed, 7)!, 7)).toBe('1,250.50');
    }
  });
});
