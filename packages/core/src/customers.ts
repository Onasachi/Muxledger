import { encodeMuxedContract } from '@muxledger/stellar';
import { type Actor, audit } from './audit.js';
import { pgCode, pgConstraint, type Queryable, type Tx, UNIQUE_VIOLATION } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';

export interface Customer {
  id: string;
  tenantId: string;
  externalRef: string;
  muxedId: bigint;
  /** The `W...` deposit address. */
  address: string;
  status: 'active' | 'disabled';
  createdAt: Date;
}

interface CustomerRow {
  id: string;
  tenant_id: string;
  external_ref: string;
  muxed_id: string;
  address_w: string;
  status: 'active' | 'disabled';
  created_at: Date;
}

const COLUMNS = 'id, tenant_id, external_ref, muxed_id, address_w, status, created_at';

const fromRow = (r: CustomerRow): Customer => ({
  id: r.id,
  tenantId: r.tenant_id,
  externalRef: r.external_ref,
  // u64: a JS number would silently corrupt IDs above 2^53.
  muxedId: BigInt(r.muxed_id),
  address: r.address_w,
  status: r.status,
  createdAt: r.created_at,
});

/**
 * Creates a customer and their deposit address.
 *
 * IDs are sequential per tenant, starting at 1. ID 0 is never issued, so that an
 * address built by someone who forgot the ID cannot belong to a customer.
 */
export async function createCustomer(
  tx: Tx,
  tenantId: string,
  externalRef: string,
): Promise<Customer> {
  if (externalRef.length < 1 || externalRef.length > 255) {
    throw new LedgerError('invalid_request', 'external_ref must be 1 to 255 characters');
  }
  const existing = await findByExternalRef(tx, tenantId, externalRef);
  if (existing) throw customerExists(existing.id);

  // The row lock serialises allocation; a rollback gives the ID back.
  const { rows: allocated } = await tx.query<{ muxed_id: string; account_c: string }>(
    `UPDATE tenants SET next_muxed_id = next_muxed_id + 1
      WHERE id = $1 AND next_muxed_id <= 18446744073709551615
      RETURNING next_muxed_id - 1 AS muxed_id, account_c`,
    [tenantId],
  );
  if (!allocated[0]) throw new LedgerError('muxed_ids_exhausted', 'no deposit IDs left');
  const muxedId = BigInt(allocated[0].muxed_id);

  try {
    const { rows } = await tx.query<CustomerRow>(
      `INSERT INTO customers (id, tenant_id, external_ref, muxed_id, address_w)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
      [
        uuid(),
        tenantId,
        externalRef,
        muxedId.toString(),
        encodeMuxedContract(allocated[0].account_c, muxedId),
      ],
    );
    return fromRow(rows[0]!);
  } catch (error) {
    if (
      pgCode(error) === UNIQUE_VIOLATION &&
      pgConstraint(error) === 'customers_tenant_id_external_ref_key'
    ) {
      throw customerExists();
    }
    throw error;
  }
}

function customerExists(id?: string): LedgerError {
  return new LedgerError(
    'customer_exists',
    'a customer with this external_ref already exists',
    id ? { customer_id: id } : undefined,
  );
}

async function findByExternalRef(db: Queryable, tenantId: string, externalRef: string) {
  const { rows } = await db.query<CustomerRow>(
    `SELECT ${COLUMNS} FROM customers WHERE tenant_id = $1 AND external_ref = $2`,
    [tenantId, externalRef],
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

export async function getCustomer(db: Queryable, tenantId: string, id: string): Promise<Customer> {
  // Guards the cast: a malformed ID is "not found", not a database error.
  const { rows } = isUuid(id)
    ? await db.query<CustomerRow>(
        `SELECT ${COLUMNS} FROM customers WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      )
    : { rows: [] };
  if (!rows[0]) throw new LedgerError('customer_not_found', 'no such customer');
  return fromRow(rows[0]);
}

/** The customer a deposit ID belongs to, whatever their status. */
export async function findByMuxedId(
  db: Queryable,
  tenantId: string,
  muxedId: bigint,
): Promise<Customer | null> {
  const { rows } = await db.query<CustomerRow>(
    `SELECT ${COLUMNS} FROM customers WHERE tenant_id = $1 AND muxed_id = $2`,
    [tenantId, muxedId.toString()],
  );
  return rows[0] ? fromRow(rows[0]) : null;
}

export async function listCustomers(
  db: Queryable,
  tenantId: string,
  params: { limit: number; before?: string; externalRef?: string; search?: string },
): Promise<Customer[]> {
  const { rows } = await db.query<CustomerRow>(
    `SELECT ${COLUMNS} FROM customers
      WHERE tenant_id = $1
        AND ($2::numeric IS NULL OR muxed_id < $2)
        AND ($3::text IS NULL OR external_ref = $3)
        AND ($4::text IS NULL OR external_ref ILIKE '%' || $4 || '%'
             OR address_w = $4 OR muxed_id::text = $4 OR id::text = $4)
      ORDER BY muxed_id DESC LIMIT $5`,
    [
      tenantId,
      params.before ?? null,
      params.externalRef ?? null,
      // LIKE wildcards in user input are literals.
      params.search?.replace(/[\\%_]/g, '\\$&') ?? null,
      params.limit,
    ],
  );
  return rows.map(fromRow);
}

/** Deposits to a disabled customer go to suspense. Their balance stays theirs. */
export async function setCustomerStatus(
  tx: Tx,
  tenantId: string,
  id: string,
  status: Customer['status'],
  actor: Actor,
): Promise<Customer> {
  await getCustomer(tx, tenantId, id);
  const { rows } = await tx.query<CustomerRow>(
    `UPDATE customers SET status = $3 WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
    [tenantId, id, status],
  );
  await audit(tx, tenantId, { actor, action: `customer.${status}`, target: id });
  return fromRow(rows[0]!);
}
