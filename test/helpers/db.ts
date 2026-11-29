import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { APP_ROLE, Database, migrate, WEBHOOKS_ROLE } from '@muxledger/core';
import pg from 'pg';

export const MIGRATIONS = fileURLToPath(new URL('../../deploy/migrations', import.meta.url));

/** The roles that services connect as, as deploy/postgres-roles.sh creates them. */
export async function createRoles(serverUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: serverUrl });
  await client.connect();
  for (const role of [APP_ROLE, WEBHOOKS_ROLE]) {
    await client.query(`CREATE ROLE ${role} LOGIN`).catch((error: pg.DatabaseError) => {
      // Somebody else was faster.
      if (!['42710', '23505'].includes(error.code ?? '')) throw error;
    });
    await client.query(`ALTER ROLE ${role} PASSWORD '${role}'`).catch((error: pg.DatabaseError) => {
      if (error.code !== 'XX000') throw error; // the same, at the same time
    });
  }
  await client.end();
}

export function asRole(url: string, role: string): string {
  const other = new URL(url);
  other.username = role;
  other.password = role;
  return other.href;
}

/**
 * A migrated database of its own, dropped by `drop()`. `db` is what services have: if they
 * lack a right that they need, tests fail. `owner` may do everything.
 */
export async function createDatabase(serverUrl: string): Promise<{
  db: Database;
  owner: Database;
  webhooks: Database;
  url: string;
  drop: () => Promise<void>;
}> {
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
  const owner = new Database({ connectionString: url.href, max: 5 });
  await migrate(owner, MIGRATIONS);
  const db = new Database({ connectionString: asRole(url.href, APP_ROLE), max: 20 });
  const webhooks = new Database({ connectionString: asRole(url.href, WEBHOOKS_ROLE), max: 5 });
  return {
    db,
    owner,
    webhooks,
    url: url.href,
    drop: async () => {
      await Promise.all([db.close(), owner.close(), webhooks.close()]);
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
