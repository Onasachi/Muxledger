import {
  Account,
  encodeMuxedContractAddress,
  extractBaseAddress,
  MuxedAccount,
  StrKey,
} from '@stellar/stellar-sdk';
import { InvalidAddressError } from './errors.js';

export const U64_MAX = 2n ** 64n - 1n;

export type AddressKind = 'account' | 'muxedAccount' | 'contract' | 'muxedContract';

export interface ParsedAddress {
  kind: AddressKind;
  /** The address as given. */
  address: string;
  /** The `G...` or `C...` address that actually holds the balance. */
  base: string;
  /** The 64-bit ID, for `M...` and `W...` addresses. */
  muxedId: bigint | null;
}

/** Builds the `W...` address for a contract and a 64-bit ID. */
export function encodeMuxedContract(contractId: string, id: bigint): string {
  if (!StrKey.isValidContract(contractId)) throw new InvalidAddressError(contractId);
  if (id < 0n || id > U64_MAX) throw new RangeError(`muxed ID out of u64 range: ${id}`);
  // The SDK takes the ID as a decimal string, so no precision is lost above 2^53.
  return encodeMuxedContractAddress(contractId, id.toString());
}

/** Builds the `M...` address for an account (`G...`) and a 64-bit ID. */
export function encodeMuxedAccount(accountId: string, id: bigint): string {
  if (!StrKey.isValidEd25519PublicKey(accountId)) throw new InvalidAddressError(accountId);
  if (id < 0n || id > U64_MAX) throw new RangeError(`muxed ID out of u64 range: ${id}`);
  return new MuxedAccount(new Account(accountId, '0'), id.toString()).accountId();
}

/**
 * The address that pays into `address` with the number `id`: `W...` for a contract (`C...`),
 * `M...` for an account (`G...`). What is paid there arrives at `address`, and its event says `id`.
 */
export function numberedAddress(address: string, id: bigint): string {
  return StrKey.isValidContract(address)
    ? encodeMuxedContract(address, id)
    : encodeMuxedAccount(address, id);
}

/** Splits a `W...` address into its contract and ID. */
export function decodeMuxedContract(address: string): { contractId: string; id: bigint } {
  if (!isMuxedContract(address)) throw new InvalidAddressError(address);
  // 32-byte contract ID followed by the big-endian 8-byte ID (SEP-23, CAP-84).
  const raw = StrKey.decodeMuxedContract(address);
  const id = new DataView(raw.buffer, raw.byteOffset + 32, 8).getBigUint64(0);
  return { contractId: extractBaseAddress(address), id };
}

export function isMuxedContract(address: string): boolean {
  return StrKey.isValidMuxedContract(address);
}

export function isContract(address: string): boolean {
  return StrKey.isValidContract(address);
}

/**
 * Parses any address that can receive a Stellar Asset Contract transfer.
 *
 * @throws {InvalidAddressError} for anything else, including claimable balance
 * and liquidity pool addresses, which are valid strkeys but not valid
 * destinations.
 */
export function parseAddress(address: string): ParsedAddress {
  if (StrKey.isValidEd25519PublicKey(address)) {
    return { kind: 'account', address, base: address, muxedId: null };
  }
  if (StrKey.isValidContract(address)) {
    return { kind: 'contract', address, base: address, muxedId: null };
  }
  if (StrKey.isValidMuxedContract(address)) {
    const { contractId, id } = decodeMuxedContract(address);
    return { kind: 'muxedContract', address, base: contractId, muxedId: id };
  }
  if (StrKey.isValidMed25519PublicKey(address)) {
    const muxed = MuxedAccount.fromAddress(address, '0');
    return {
      kind: 'muxedAccount',
      address,
      base: muxed.baseAccount().accountId(),
      muxedId: BigInt(muxed.id()),
    };
  }
  throw new InvalidAddressError(address);
}
