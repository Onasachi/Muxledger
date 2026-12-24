/** Formats an integer amount. Works on strings: amounts do not fit in numbers. */
export function formatAmount(units: string, decimals: number): string {
  const negative = units.startsWith('-');
  const digits = (negative ? units.slice(1) : units).padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const shown = decimals === 0 ? '' : `.${fraction.padEnd(2, '0')}`;
  return `${negative ? '−' : ''}${grouped}${shown}`;
}

const I128_MAX = 2n ** 127n - 1n;

/**
 * Parses what a person typed into smallest units. Null if it is not a valid amount, or not
 * certain which: "1,500" is one and a half to some and fifteen hundred to others.
 */
export function parseUnits(text: string, decimals: number): string | null {
  const typed = text.trim();
  // Longer ones cannot be valid, and take long to find that out about.
  if (typed.length > 60) return null;
  const number = plainNumber(typed);
  if (number === null) return null;
  const [whole = '', fraction = ''] = number.split('.');
  if (fraction.length > decimals) return null;
  const units = BigInt(whole + fraction.padEnd(decimals, '0'));
  return units > 0n && units <= I128_MAX ? units.toString() : null;
}

function plainNumber(typed: string): string | null {
  if (/^\d+(\.\d+)?$/.test(typed)) return typed;
  // Separators of thousands, if there is no doubt that they are: 1,250.50 or 1,250,000
  if (/^\d{1,3}(,\d{3})+\.\d+$/.test(typed) || /^\d{1,3}(,\d{3}){2,}$/.test(typed)) {
    return typed.replaceAll(',', '');
  }
  // A decimal comma, if it cannot be anything else: 1,5 or 1,50
  if (/^\d+,\d{1,2}$/.test(typed)) return typed.replace(',', '.');
  return null;
}

/** A period, for people: "30 days", "week", "2 hours". */
export function formatPeriod(seconds: number): string {
  const plural = (n: number, unit: string) => (n === 1 ? unit : `${n} ${unit}s`);
  if (seconds % 604_800 === 0 && seconds / 604_800 <= 4) return plural(seconds / 604_800, 'week');
  if (seconds % 86_400 === 0) return plural(seconds / 86_400, 'day');
  if (seconds % 3_600 === 0) return plural(seconds / 3_600, 'hour');
  if (seconds % 60 === 0) return plural(seconds / 60, 'minute');
  return plural(seconds, 'second');
}

/** A day, for people: "24 Jan 2027", in UTC. */
export function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function shorten(text: string, head = 6, tail = 6): string {
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;
}

export function formatTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1_000));
  if (s < 60) return `${s}s ago`;
  if (s < 3_600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3_600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

const EXPLORERS: Record<string, string> = {
  'Public Global Stellar Network ; September 2015': 'https://stellar.expert/explorer/public',
  'Test SDF Network ; September 2015': 'https://stellar.expert/explorer/testnet',
};

export function networkName(passphrase: string): string {
  if (passphrase.startsWith('Public')) return 'Mainnet';
  if (passphrase.startsWith('Test SDF Network')) return 'Testnet';
  return 'Local';
}

export function explorerUrl(passphrase: string, kind: 'tx' | 'contract', id: string) {
  const base = EXPLORERS[passphrase];
  return base ? `${base}/${kind}/${id}` : null;
}

export const SUSPENSE_REASONS: Record<string, string> = {
  no_id: 'Sent to the plain C address, without an ID',
  unknown_id: 'The ID belongs to nobody',
  unusable_id: 'The ID is not a number',
  customer_disabled: 'The customer is disabled',
  asset_disabled: 'The asset is disabled',
};
