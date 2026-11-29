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

export class Database implements Queryable {
  readonly pool: pg.Pool;

  constructor(options: string | pg.PoolConfig) {
    this.pool = new pg.Pool(typeof options === 'string' ? { connectionString: options } : options);
    // Idle clients can error when the server goes away. Queries report their own
    // errors; without a listener this one would crash the process.
    this.pool.on('error', () => {});
  }

  query<R extends pg.QueryResultRow>(text: string, values?: unknown[]) {
    return this.pool.query<R>(text, values);
  }

  /**
   * Runs `fn` in a transaction. Deadlocks and serialization failures are retried,
   * so `fn` must not have effects outside the database.
   */
  async tx<T>(fn: (tx: Tx) => Promise<T>, attempts = 5): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await fn(client as unknown as Tx);
        // Deferred constraints (balanced ledger) are checked here.
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch((e: Error) => {
          broken = e;
        });
        if (attempt < attempts && RETRYABLE.has(pgCode(error) ?? '')) continue;
        throw error;
      } finally {
        client.release(broken);
      }
    }
  }

  /**
   * Runs `fn` while holding a session advisory lock, or returns null if another
   * session has it. The lock is released when the connection dies, so a crashed
   * process cannot keep it.
   */
  async tryLock<T>(key: string, fn: () => Promise<T>): Promise<T | null> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key],
      );
      if (!rows[0]!.locked) return null;
      try {
        return await fn();
      } finally {
        await client
          .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
          .catch((e: Error) => {
            broken = e; // closing the connection releases the lock
          });
      }
    } finally {
      client.release(broken);
    }
  }

  /**
   * Calls `onNotify` for every NOTIFY on `channel` until aborted. Reconnects on
   * failure. Notifications are hints: listeners must also poll.
   */
  listen(channel: string, onNotify: (payload: string) => void, signal: AbortSignal): void {
    const run = async () => {
      while (!signal.aborted) {
        const client = await this.pool.connect().catch(() => null);
        if (client) {
          await new Promise<void>((resolve) => {
            const done = () => {
              signal.removeEventListener('abort', done);
              resolve();
            };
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

  close(): Promise<void> {
    return this.pool.end();
  }
}

export function pgCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

export function pgConstraint(error: unknown): string | undefined {
  return error instanceof Error && 'constraint' in error ? String(error.constraint) : undefined;
}

export const UNIQUE_VIOLATION = '23505';
