/** Deeper than anything that Stellar Core accepts. */
const MAX_DEPTH = 4_000;

/**
 * Decodes XDR that came from the network.
 *
 * The SDK stops at a depth that the network allows: a transaction that nests deeper is
 * valid, also when it fails, and costs next to nothing. If it could not be decoded, its
 * whole ledger could not be read, and whoever put it there would have stopped us for good.
 */
export function decodeXdr<T>(
  type: { fromXdrObject(object: never): T; readonly schema: unknown },
  base64: string,
): T {
  const { decode } = type.schema as {
    decode(bytes: Uint8Array, options: { maxDepth: number }): never;
  };
  const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
  return type.fromXdrObject(decode.call(type.schema, bytes, { maxDepth: MAX_DEPTH }));
}
