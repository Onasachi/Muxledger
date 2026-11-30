// What start.sh asks about a database that is looked after by somebody else: how the role that serves
// connects to it. After `set-up`, there is that role, and everything is migrated, by the owner.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const need = (name) => {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`error: ${name} is not set`);
    process.exit(1);
  }
  return value;
};
const owner = need('OWNER_DATABASE_URL');
const password = need('APP_DB_PASSWORD');

if (process.argv[2] === 'set-up') {
  const core = path.join(import.meta.dirname, 'packages/core');
  const { escapeLiteral } = createRequire(path.join(core, 'package.json'))('pg');
  const { Database, migrate, pinNetwork } = await import(
    pathToFileURL(path.join(core, 'dist/index.js')).href
  );
  const db = new Database(owner);
  const { rowCount: known } = await db.query(
    `SELECT 1 FROM pg_roles WHERE rolname = 'muxledger_app'`,
  );
  const secret = escapeLiteral(password);
  await db.query(
    known
      ? `ALTER ROLE muxledger_app PASSWORD ${secret}`
      : `CREATE ROLE muxledger_app LOGIN PASSWORD ${secret}`,
  );
  await db.query(`DO $$ BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO muxledger_app', current_database());
  END $$`);
  const { applied, total } = await migrate(db, need('MIGRATIONS_DIR'));
  await pinNetwork(db, need('STELLAR_NETWORK_PASSPHRASE'));
  await db.close();
  console.error(
    applied.length > 0 ? `applied ${applied.join(', ')}` : `up to date (${total} migrations)`,
  );
}

const url = new URL(owner);
url.username = 'muxledger_app';
url.password = encodeURIComponent(password);
console.log(url.href);
