import type { Queryable } from './db.js';

/** Who did something: an API key, the CLI, or a background service. */
export type Actor = string;

export async function audit(
  db: Queryable,
  tenantId: string,
  entry: { actor: Actor; action: string; target?: string; detail?: Record<string, unknown> },
): Promise<void> {
  await db.query(
    'INSERT INTO audit_log (tenant_id, actor, action, target, detail) VALUES ($1, $2, $3, $4, $5)',
    [tenantId, entry.actor, entry.action, entry.target ?? null, entry.detail ?? {}],
  );
}
