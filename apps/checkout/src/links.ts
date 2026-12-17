import { randomBytes } from 'node:crypto';
import { Account, encodeMuxedContractAddress, MuxedAccount } from '@stellar/stellar-sdk';

/**
 * A pay link is paid at its own address: the shop's account with the link's number. On Stellar
 * since Protocol 30 a contract account has such addresses too (`W...`, CAP-0076), as a classic
 * account has (`M...`). What is paid there arrives in the shop's own account, and the network says
 * the number: so every payment is matched to its link without a memo, and nobody holds the money
 * on the way, not even this app.
 */
export function payAddress(account: string, muxedId: bigint): string {
  if (account.startsWith('C')) return encodeMuxedContractAddress(account, muxedId.toString());
  if (account.startsWith('G')) {
    return new MuxedAccount(new Account(account, '0'), muxedId.toString()).accountId();
  }
  throw new Error(`${account.slice(0, 1)}... is not an account that can be paid at a number`);
}

/** The largest number an address can carry. */
const U64_MAX = 2n ** 64n - 1n;

/**
 * A number for a new link: random, so that the numbers of a shop's links say nothing about how
 * many it has, and different from every number in `taken` (its other links, and the shop's own
 * number at this business). Never 0, which some wallets drop.
 */
export function newMuxedId(taken: ReadonlySet<bigint>, random = randomBytes): bigint {
  for (;;) {
    const id = random(8).readBigUInt64BE() & U64_MAX;
    if (id !== 0n && !taken.has(id)) return id;
  }
}

const SLUG_LETTERS = 'abcdefghijkmnpqrstuvwxyz23456789';

/** What a link is called in its URL: 12 letters and digits that cannot be mistaken for others. */
export function newSlug(random = randomBytes): string {
  return [...random(12)].map((byte) => SLUG_LETTERS[byte % SLUG_LETTERS.length]).join('');
}

export const SLUG = /^[a-km-np-z2-9]{12}$/;
