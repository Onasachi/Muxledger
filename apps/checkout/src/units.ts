/** Every asset on Stellar has seven decimals. Amounts are whole numbers of the smallest unit. */
const DECIMALS = 7;

/** What a person typed, in the smallest unit. Null if it is not an amount. */
export function parseAmount(text: string): bigint | null {
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(text.trim());
  if (!match) return null;
  const amount = BigInt(match[1]! + (match[2] ?? '').padEnd(DECIMALS, '0'));
  return amount > 0n ? amount : null;
}

/** For people: at least two decimals, and no more than there are. */
export function formatAmount(amount: string | bigint): string {
  const value = BigInt(amount);
  const digits = (value < 0n ? -value : value).toString().padStart(DECIMALS + 1, '0');
  const whole = digits.slice(0, -DECIMALS).replace(/\B(?=(\d{3})+$)/g, ',');
  const fraction = digits.slice(-DECIMALS).replace(/0+$/, '').padEnd(2, '0');
  return `${value < 0n ? '-' : ''}${whole}.${fraction}`;
}
