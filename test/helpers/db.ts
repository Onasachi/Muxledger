import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Database, migrate } from '@muxledger/core';
import pg from 'pg';

export const MIGRATIONS = fileURLToPath(new URL('../../deploy/migrations', import.meta.url));

/** A migrated database of its own, dropped by `drop()`. */
export async function createDatabase(
  serverUrl: string,
): Promise<{ db: Database; url: string; drop: () => Promise<void> }> {
  const name = `test_${randomBytes(6).toString('hex')}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: serverUrl });
    await client.connect();
    await client.query(sql);
    await client.end();
  };
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const db = new Database({ connectionString: url.href, max: 20 });
  await migrate(db, MIGRATIONS);
  return {
    db,
    url: url.href,
    drop: async () => {
      await db.close();
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
