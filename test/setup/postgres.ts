import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { createRoles } from '../helpers/db.js';

const URL_ =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://muxledger:muxledger@localhost:54329/muxledger';

declare module 'vitest' {
  interface ProvidedContext {
    databaseUrl: string;
  }
}

/** Checks that a test Postgres is running (`pnpm dev:up`). */
export default async function setup(project: TestProject): Promise<void> {
  const client = new pg.Client({ connectionString: URL_ });
  await client.connect().catch((error: Error) => {
    throw new Error(`no Postgres at ${URL_} (run "pnpm dev:up"): ${error.message}`);
  });
  const { rows } = await client.query<{ v: string }>(
    `SELECT current_setting('server_version_num') AS v`,
  );
  await client.end();
  if (Number(rows[0]!.v) < 150_000) throw new Error('Postgres 15 or later is required');
  await createRoles(URL_);
  project.provide('databaseUrl', URL_);
}
