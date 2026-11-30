/** A JSON-RPC error returned by the server: the request was understood and refused. */
export class RpcError extends Error {
  override readonly name = 'RpcError';
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message} (${code})`);
  }
}

/** The request may or may not have reached the server: network failure, timeout, 5xx. */
export class RpcTransportError extends Error {
  override readonly name = 'RpcTransportError';
  constructor(
    readonly method: string,
    message: string,
    options?: { cause?: unknown; status?: number; final?: boolean },
  ) {
    super(`${method}: ${message}`, { cause: options?.cause });
    this.status = options?.status;
    this.final = options?.final ?? false;
  }
  readonly status: number | undefined;
  /** Asking for the same again will not help. */
  readonly final: boolean;
}

/** The position asked for is older than anything the RPC still stores. */
export class EventWindowExpiredError extends Error {
  override readonly name = 'EventWindowExpiredError';
  constructor(
    readonly requestedLedger: number,
    readonly oldestLedger: number,
  ) {
    super(
      `ledger ${requestedLedger} has left the RPC event window (oldest is ${oldestLedger}); backfill is required`,
    );
  }
}

/** The RPC node is behind the position asked for. Retry later, or on another node. */
export class RpcBehindError extends Error {
  override readonly name = 'RpcBehindError';
  constructor(
    readonly requestedLedger: number,
    readonly latestLedger: number,
  ) {
    super(`RPC is at ledger ${latestLedger}, behind ${requestedLedger}`);
  }
}

export class InvalidAddressError extends Error {
  override readonly name = 'InvalidAddressError';
  constructor(readonly address: string) {
    super(`not a G, M, C or W address: ${address}`);
  }
}
