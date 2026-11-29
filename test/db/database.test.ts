import { Database, LedgerError } from '@muxledger/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

let admin: Database;

beforeAll(() => {
  admin = new Database(inject('databaseUrl'));
});
afterAll(() => admin.close());

const open = (max: number, limits = false) =>
  new Database({ connectionString: inject('databaseUrl'), max, limits });

const pidOf = async (db: Pick<Database, 'query'>) =>
  (await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
const kill = (pid: number) => admin.query('SELECT pg_terminate_backend($1)', [pid]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a database connection', () => {
  it('that dies between two queries of a transaction ends the transaction, not the process', async () => {
    const db = open(1);
    const crashed: unknown[] = [];
    const onCrash = (error: unknown) => crashed.push(error);
    process.on('uncaughtException', onCrash);
    await expect(
      db.tx(async (tx) => {
        await kill(await pidOf(tx));
        // Nobody is waiting for an answer when the connection closes.
        await sleep(200);
        await tx.query('SELECT 1');
      }),
    ).rejects.toThrow();
    process.off('uncaughtException', onCrash);
    expect(crashed).toEqual([]);
    // The pool has one connection. It was replaced.
    expect((await db.query('SELECT 1')).rowCount).toBe(1);
    await db.close();
  });

  it('is kept when a request was merely refused', async () => {
    const db = open(1);
    const before = await pidOf(db);
    const refused = db.tx(async () => {
      throw new LedgerError('insufficient_funds', 'no');
    });
    await expect(refused).rejects.toMatchObject({ code: 'insufficient_funds' });
    await expect(db.tx((tx) => tx.query('SELECT 1/0'))).rejects.toThrow('division by zero');
    expect(await pidOf(db)).toBe(before);
    await db.close();
  });

  it('is noticed when its other end is gone, and cannot hold others up', async () => {
    const db = open(2, true);
    const setting = async (from: Pick<Database, 'query'>, name: string) =>
      (await from.query<{ v: string }>('SELECT current_setting($1) AS v', [name])).rows[0]!.v;
    expect(await setting(db, 'statement_timeout')).toBe('1min');
    expect(await setting(db, 'lock_timeout')).toBe('20s');
    expect(await setting(db, 'idle_in_transaction_session_timeout')).toBe('1min');
    expect(await setting(db, 'tcp_keepalives_idle')).toBe('15');
    expect(await setting(db, 'tcp_user_timeout')).toBe('35000');
    // Reading everything, or migrating, may take its time.
    const patient = open(2);
    expect(await setting(patient, 'statement_timeout')).toBe('0');
    expect(await setting(patient, 'tcp_keepalives_idle')).toBe('15');
    await Promise.all([db.close(), patient.close()]);
  });
});

describe('a lock', () => {
  it('does not use up the connections that its holder needs', async () => {
    const db = open(2);
    const held = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        db.tryLock(`test:pool:${i}`, async () => {
          await sleep(50);
          return (await db.query('SELECT 1')).rowCount;
        }),
      ),
    );
    expect(held).toEqual(Array(8).fill(1));
    await db.close();
  });

  it('is held by one at a time, and dies with its connection', async () => {
    const [a, b] = [open(2), open(2)];
    const key = `test:lock:${Math.random()}`;
    let release = () => {};
    const working = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = a.tryLock(key, async () => {
      await working;
      return 'done';
    });
    await sleep(100);
    expect(await b.tryLock(key, async () => 'mine')).toBeNull();
    // The machine of the first one loses its network.
    const { rows } = await admin.query<{ pid: number }>(
      `SELECT l.pid FROM pg_locks l
        WHERE l.locktype = 'advisory'
          AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended($1, 0)`,
      [key],
    );
    await kill(rows[0]!.pid);
    await sleep(200);
    expect(await b.tryLock(key, async () => 'mine')).toBe('mine');
    release();
    expect(await first).toBe('done');
    await Promise.all([a.close(), b.close()]);
  });
});

describe('a listener', () => {
  it('that is told to stop while it is still connecting lets go', async () => {
    const closed = async (db: Database) =>
      Promise.race([db.close().then(() => 'closed'), sleep(5_000).then(() => 'stuck')]);
    for (const after of [0, 0, 1, 2, 5, 10, 20]) {
      const db = open(2);
      const stop = new AbortController();
      for (let i = 0; i < 4; i++) db.listen(`test_stop_${i}`, () => {}, stop.signal);
      if (after) await sleep(after);
      stop.abort();
      expect(await closed(db)).toBe('closed');
    }
  });

  it('comes back after its connection was lost, and does not use up the others', async () => {
    const db = open(1);
    const stop = new AbortController();
    const heard: string[] = [];
    for (const channel of ['test_a', 'test_b', 'test_c']) {
      db.listen(channel, (payload) => heard.push(payload), stop.signal);
    }
    await sleep(300);
    await db.query(`SELECT pg_notify('test_b', '1')`);
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'LISTEN "test\\_%'`,
    );
    await sleep(2_000);
    await db.query(`SELECT pg_notify('test_c', '2')`);
    await sleep(200);
    stop.abort();
    expect(heard).toEqual(['1', '2']);
    await db.close();
  });
});
