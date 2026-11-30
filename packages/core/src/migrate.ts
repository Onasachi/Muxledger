import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Database } from './db.js';
import { applyGrants } from './grants.js';

export interface MigrationResult {
  applied: string[];
  total: number;
  /** Roles that were granted what they need. */
  roles: string[];
}

/** What has to be so before a file can be applied, and was not always. */
const BEFOREHAND: Record<string, string> = {
  // Keys that were valid for longer than there are dates with four digits.
  '0021_finite.sql': `
    UPDATE api_keys SET expires_at = '9998-12-31Z' WHERE expires_at > '9998-12-31Z';
    UPDATE tenants SET webhook_secret_prev_until = '9998-12-31Z'
     WHERE webhook_secret_prev_until > '9998-12-31Z'`,
};

/**
 * Applies `NNNN_name.sql` files in order, each in its own transaction.
 *
 * Refuses to run if a file that was already applied has since been edited: what is
 * in the database would no longer be what is in the repository.
 */
export async function migrate(db: Database, directory: string): Promise<MigrationResult> {
  const files = (await readdir(directory)).filter((f) => /^\d{4}_\w+\.sql$/.test(f)).sort();
  if (files.length === 0) throw new Error(`no migrations in ${directory}`);

  const result = await db.tryLock('muxledger:migrate', async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    const { rows } = await db.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations',
    );
    const known = new Map(rows.map((r) => [r.name, r.checksum]));

    const applied: string[] = [];
    for (const name of files) {
      const sql = await readFile(path.join(directory, name), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = known.get(name);
      if (previous === checksum) continue;
      if (previous) throw new Error(`migration ${name} was modified after it was applied`);
      await db.tx(async (tx) => {
        // Waiting in line for a table that somebody is using blocks everybody after us.
        await tx.query(`SET LOCAL lock_timeout = '30s'`);
        if (BEFOREHAND[name]) await tx.query(BEFOREHAND[name]);
        await tx.query(sql);
        await tx.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          name,
          checksum,
        ]);
      });
      applied.push(name);
    }
    return { applied, total: files.length, roles: await applyGrants(db) };
  });
  if (!result) throw new Error('another process is migrating');
  return result;
}

/** Throws unless every migration in `directory` has been applied. */
export async function assertMigrated(db: Database, directory: string): Promise<void> {
  const files = (await readdir(directory)).filter((f) => /^\d{4}_\w+\.sql$/.test(f));
  const { rows } = await db
    .query<{ name: string }>('SELECT name FROM schema_migrations')
    .catch(() => ({ rows: [] as { name: string }[] }));
  const known = new Set(rows.map((r) => r.name));
  const missing = files.filter((f) => !known.has(f));
  if (missing.length > 0) {
    throw new Error(
      `database is not migrated (missing ${missing.join(', ')}); run "muxledger migrate"`,
    );
  }
}

/** Records the network on first use, and refuses any other one afterwards. */
export async function pinNetwork(db: Database, networkPassphrase: string): Promise<void> {
  const read = async () =>
    (await db.query<{ network_passphrase: string }>('SELECT network_passphrase FROM deployment'))
      .rows[0]?.network_passphrase;
  let pinned = await read();
  if (pinned === undefined) {
    await db.query(
      'INSERT INTO deployment (network_passphrase) VALUES ($1) ON CONFLICT DO NOTHING',
      [networkPassphrase],
    );
    pinned = await read();
  }
  if (pinned !== networkPassphrase) {
    throw new Error(`this database belongs to "${pinned}", not "${networkPassphrase}"`);
  }
}
