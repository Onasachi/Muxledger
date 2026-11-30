import pg from 'pg';

/** Anything that can run a query: a pool or a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
}

/** A query runner that is inside a transaction. Branded so it cannot be a pool. */
export type Tx = Queryable & { readonly __tx: true };

const RETRYABLE = new Set([
  '40001', // serialization failure
  '40P01', // deadlock
]);

export interface DatabaseOptions {
  connectionString: string;
  /** Connections for queries and transactions. */
  max?: number;
  /**
   * Limits for long-running services: nothing may wait or run for long. Not for
   * migrations, or for commands that read everything.
   */
  limits?: boolean;
}

/**
 * Lets the server notice within a minute that a client's machine is gone, and with it
 * give up its locks. Otherwise a machine that lost power would keep them for hours.
 */
const DEAD_PEER =
  '-c tcp_keepalives_idle=15 -c tcp_keepalives_interval=5 -c tcp_keepalives_count=4 ' +
  '-c tcp_user_timeout=35000';

/** A role can be set to something else, by whoever has it. (`migrate` takes that back.) */
const SETTINGS =
  '-c search_path=public -c default_transaction_read_only=off ' +
  '-c default_transaction_isolation=read\\ committed -c default_transaction_deferrable=off ' +
  '-c datestyle=ISO -c intervalstyle=postgres -c bytea_output=hex -c array_nulls=on ' +
  '-c standard_conforming_strings=on -c transform_null_equals=off -c statement_timeout=0 ' +
  '-c lock_timeout=0 -c idle_in_transaction_session_timeout=0 -c idle_session_timeout=0';

const LIMITS = {
  statement_timeout: 60_000,
  lock_timeout: 20_000,
  idle_in_transaction_session_timeout: 60_000,
  // Ours, in case the server cannot answer any more.
  query_timeout: 75_000,
  // Also waiting for a free connection.
  connectionTimeoutMillis: 15_000,
} as const;

export class Database implements Queryable {
  readonly pool: pg.Pool;
  /**
   * For locks and listeners, which keep a connection for as long as they live. If they
   * took theirs from the same pool, whoever holds a lock could wait forever for a
   * connection that others hold while they wait for the lock.
   */
  readonly #sessions: pg.Pool;

  constructor(options: string | DatabaseOptions) {
    const {
      connectionString,
      max = 10,
      limits = false,
    } = typeof options === 'string' ? { connectionString: options } : options;
    const base: pg.PoolConfig = {
      connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: 15_000,
      options: `${DEAD_PEER} ${SETTINGS}`,
    };
    this.pool = new pg.Pool({ ...base, max, ...(limits && LIMITS) });
    this.#sessions = new pg.Pool({ ...base, max: 1_000, connectionTimeoutMillis: 15_000 });
    // Idle clients can error when the server goes away. Queries report their own
    // errors; without a listener this one would crash the process.
    for (const pool of [this.pool, this.#sessions]) pool.on('error', () => {});
  }

  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]) {
    return this.pool.query<R>(text, values);
  }

  /**
   * Runs `fn` in a transaction. Deadlocks and serialization failures are retried,
   * so `fn` must not have effects outside the database.
   */
  async tx<T>(fn: (tx: Tx) => Promise<T>, attempts = 5): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withClient(this.pool, async (client, discard) => {
          try {
            await client.query('BEGIN');
            const result = await fn(client as unknown as Tx);
            // Deferred constraints (balanced ledger) are checked here.
            await client.query('COMMIT');
            return result;
          } catch (error) {
            await client.query('ROLLBACK').catch(discard);
            throw error;
          }
        });
      } catch (error) {
        if (attempt < attempts && RETRYABLE.has(pgCode(error) ?? '')) continue;
        throw error;
      }
    }
  }

  /**
   * Runs `fn` while holding a session advisory lock, or returns null if another
   * session has it. The lock is released when the connection dies, so a crashed
   * process cannot keep it. That also means that `fn` may lose it: the lock is there to
   * avoid waste, never to make something safe that otherwise is not.
   */
  async tryLock<T>(key: string, fn: () => Promise<T>): Promise<T | null> {
    return withClient(this.#sessions, async (client, discard) => {
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key],
      );
      if (!rows[0]!.locked) return null;
      try {
        return await fn();
      } finally {
        // Closing the connection releases the lock, too.
        await client
          .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
          .catch(discard);
      }
    });
  }

  /**
   * Calls `onNotify` for every NOTIFY on `channel` until aborted. Reconnects on
   * failure. Notifications are hints: listeners must also poll.
   */
  listen(channel: string, onNotify: (payload: string) => void, signal: AbortSignal): void {
    const run = async () => {
      while (!signal.aborted) {
        const client = await this.#sessions.connect().catch(() => null);
        if (client) {
          await new Promise<void>((resolve) => {
            const done = () => {
              signal.removeEventListener('abort', done);
              resolve();
            };
            // It may have been told to stop while it was connecting.
            if (signal.aborted) return done();
            signal.addEventListener('abort', done, { once: true });
            client.on('error', done);
            client.on('end', done);
            client.on('notification', (n) => onNotify(n.payload ?? ''));
            client.query(`LISTEN ${pg.escapeIdentifier(channel)}`).catch(done);
          });
          client.removeAllListeners('notification');
          client.release(true);
        }
        if (!signal.aborted) await new Promise((r) => setTimeout(r, 1_000).unref());
      }
    };
    void run();
  }

  async close(): Promise<void> {
    await Promise.all([this.pool.end(), this.#sessions.end()]);
  }
}

/** Lends out a connection. One that is discarded is closed instead of being lent again. */
async function withClient<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient, discard: (reason: Error) => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const discard = (reason: Error) => {
    broken ??= reason;
  };
  // It can fail between two queries, when nobody is waiting for an answer. Without a
  // listener that would end the process.
  client.on('error', discard);
  try {
    return await fn(client, discard);
  } finally {
    client.off('error', discard);
    client.release(broken);
  }
}

export function pgCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

export function pgConstraint(error: unknown): string | undefined {
  return error instanceof Error && 'constraint' in error ? String(error.constraint) : undefined;
}

export const UNIQUE_VIOLATION = '23505';
