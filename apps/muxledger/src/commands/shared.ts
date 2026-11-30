import { Database, getTenant, isUuid, listTenants, type Tenant } from '@muxledger/core';
import { UsageError } from '../args.js';
import { read, required } from '../config.js';

export type Command = (argv: string[]) => Promise<void>;

export function print(value: unknown): void {
  console.log(
    typeof value === 'string'
      ? value
      : JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
  );
}

export async function withDatabase<T>(fn: (db: Database) => Promise<T>): Promise<T> {
  const db = new Database({ connectionString: required(process.env, 'DATABASE_URL'), max: 4 });
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

/** Finds a tenant by ID, account or unambiguous name. */
export async function findTenant(db: Database, ref: string): Promise<Tenant> {
  if (isUuid(ref)) return getTenant(db, ref);
  const matches = (await listTenants(db)).filter((t) => t.account === ref || t.name === ref);
  if (matches.length !== 1) {
    throw new UsageError(
      matches.length === 0 ? `no tenant "${ref}"` : `several tenants match "${ref}"`,
    );
  }
  return matches[0]!;
}

/** The human running the command, for the audit log. */
export function operator(): string {
  return `cli:${read(process.env, 'MUXLEDGER_OPERATOR') ?? read(process.env, 'USER') ?? 'unknown'}`;
}
