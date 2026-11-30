// What start.sh does to a database that is looked after by somebody else.
//
//   database.mjs set-up   creates the role that serves, and migrates, as the owner
//   database.mjs url      says how the role that serves connects
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const here = import.meta.dirname;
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

if (process.argv[2] === 'url') {
  const url = new URL(owner);
  url.username = 'muxledger_app';
  url.password = encodeURIComponent(password);
  console.log(url.href);
  process.exit(0);
}

const { Client } = createRequire(path.join(here, 'packages/core/package.json'))('pg');
const client = new Client({ connectionString: owner });
await client.connect();
const { rowCount: known } = await client.query(
  `SELECT 1 FROM pg_roles WHERE rolname = 'muxledger_app'`,
);
const secret = client.escapeLiteral(password);
await client.query(
  known
    ? `ALTER ROLE muxledger_app PASSWORD ${secret}`
    : `CREATE ROLE muxledger_app LOGIN PASSWORD ${secret}`,
);
await client.query(`DO $$ BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO muxledger_app', current_database());
END $$`);
await client.end();
const { status } = spawnSync(
  process.execPath,
  [path.join(here, 'apps/muxledger/dist/main.js'), 'migrate'],
  { env: { ...process.env, DATABASE_URL: owner }, stdio: ['ignore', 2, 2] },
);
process.exit(status ?? 1);
