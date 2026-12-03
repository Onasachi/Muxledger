import { randomInt } from 'node:crypto';
import { isMuxedContract, parseAddress, U64_MAX } from '@muxledger/stellar';
import { type Actor, audit } from './audit.js';
import { pgCode, pgConstraint, type Queryable, type Tx, UNIQUE_VIOLATION } from './db.js';
import { LedgerError } from './errors.js';
import { isUuid, uuid } from './ids.js';
import { getTenant, pooled } from './tenants.js';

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

/** A deposit ID is a customer number and this many possible tails. */
const TAILS = 1_000_000_000n;

/**
 * Creates a customer and their deposit address.
 *
 * IDs are sequential per tenant with a random tail: customer 1482 gets 1482 and nine
 * digits. A plain sequence is only unique as long as the database remembers it. After a
 * restore from a backup it would issue forgotten IDs again, and whatever arrives for
 * their first owners would be credited to somebody else.
 *
 * ID 0 is never issued, so that an address built by someone who forgot the ID cannot
 * belong to a customer.
 */
export async function createCustomer(
  tx: Tx,
  tenantId: string,
  externalRef: string,
): Promise<Customer> {
  // Customers of a pooled account, which a business made since they were retired has not.
  pooled(await getTenant(tx, tenantId));
  await assertNewRef(tx, tenantId, externalRef);
  return insertCustomer(tx, tenantId, externalRef, await nextMuxedId(tx, tenantId));
}

/**
 * The next number of a business's customers: of a pooled customer, or of an account that a
 * customer holds. The row lock serialises it; a rollback gives the number back.
 */
export async function nextMuxedId(tx: Queryable, tenantId: string): Promise<bigint> {
  const { rows } = await tx.query<{ number: string }>(
    `UPDATE deposit_id_counters SET next = next + 1
      WHERE tenant_id = $1 AND next < ${U64_MAX / TAILS}
      RETURNING next - 1 AS number`,
    [tenantId],
  );
  if (!rows[0]) throw new LedgerError('muxed_ids_exhausted', 'no deposit IDs left');
  return BigInt(rows[0].number) * TAILS + BigInt(randomInt(Number(TAILS)));
}

/**
 * Creates a customer again that this database has lost, with the address they had.
 *
 * Only an address of this pool, and only one that nobody has. The sequence continues
 * after it.
 */
export async function recreateCustomer(
  tx: Tx,
  tenantId: string,
  params: { externalRef: string; address: string; id?: string; actor: Actor },
): Promise<Customer> {
  await assertNewRef(tx, tenantId, params.externalRef);
  const { id = uuid() } = params;
  if (!isUuid(id)) throw new LedgerError('invalid_request', 'not the ID of a customer');
  const { rowCount: taken } = await tx.query('SELECT 1 FROM customers WHERE id = $1', [id]);
  if (taken) throw new LedgerError('invalid_request', 'this ID belongs to another customer');
  const { account } = await getTenant(tx, tenantId);
  const { kind, base, muxedId } = parse(params.address);
  if (kind !== 'muxedContract' || base !== account || !muxedId) {
    throw new LedgerError('invalid_request', 'not a deposit address of this pool');
  }
  const owner = await findByMuxedId(tx, tenantId, muxedId);
  if (owner) throw customerExists(owner.id, 'this address belongs to another customer');

  const { rowCount } = await tx.query(
    // Far ahead of everything this database has issued, it cannot be one of ours.
    `UPDATE deposit_id_counters SET next = GREATEST(next, $2::numeric + 1)
      WHERE tenant_id = $1 AND $2::numeric < LEAST(next + 10000000, ${U64_MAX / TAILS})`,
    [tenantId, (muxedId / TAILS).toString()],
  );
  if (!rowCount) throw new LedgerError('invalid_request', 'no such address was ever issued');
  const customer = await insertCustomer(tx, tenantId, params.externalRef, muxedId, id);
  await audit(tx, tenantId, {
    actor: params.actor,
    action: 'customer.restored',
    target: customer.id,
    detail: { external_ref: customer.externalRef, address: customer.address },
  });
  return customer;
}

function parse(address: string) {
  try {
    return parseAddress(address);
  } catch {
    throw new LedgerError('invalid_request', 'not an address');
  }
}

async function assertNewRef(tx: Tx, tenantId: string, externalRef: string): Promise<void> {
  if (externalRef.length < 1 || externalRef.length > 255) {
    throw new LedgerError('invalid_request', 'external_ref must be 1 to 255 characters');
  }
  const existing = await findByExternalRef(tx, tenantId, externalRef);
  if (existing) throw customerExists(existing.id);
}

async function insertCustomer(
  tx: Tx,
  tenantId: string,
  externalRef: string,
  muxedId: bigint,
  id = uuid(),
): Promise<Customer> {
  try {
    // (The address follows from that, and is for the database to say.)
    const { rows } = await tx.query<CustomerRow>(
      `INSERT INTO customers (id, tenant_id, external_ref, muxed_id)
       VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
      [id, tenantId, externalRef, muxedId.toString()],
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

function customerExists(
  id?: string,
  message = 'a customer with this external_ref already exists',
): LedgerError {
  return new LedgerError('customer_exists', message, id ? { customer_id: id } : undefined);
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

/** The customers that deposit IDs belong to, by ID. */
export async function findByMuxedIds(
  db: Queryable,
  tenantId: string,
  muxedIds: bigint[],
): Promise<Map<string, Customer>> {
  const { rows } = await db.query<CustomerRow>(
    `SELECT ${COLUMNS} FROM customers WHERE tenant_id = $1 AND muxed_id = ANY($2::numeric[])`,
    [tenantId, muxedIds.map(String)],
  );
  return new Map(rows.map((r) => [r.muxed_id, fromRow(r)]));
}

export async function listCustomers(
  db: Queryable,
  tenantId: string,
  params: {
    limit: number;
    before?: string;
    externalRef?: string;
    /** Part of a reference, or exactly an address, deposit ID or customer ID. */
    search?: string;
    /** Exactly a reference, address, deposit ID or customer ID. */
    match?: string;
  },
): Promise<Customer[]> {
  const key = params.match ?? params.search;
  const ids = key === undefined ? null : await identifiers(db, tenantId, key);
  const { rows } = await db.query<CustomerRow>(
    `SELECT ${COLUMNS} FROM customers
      WHERE tenant_id = $1
        AND ($2::numeric IS NULL OR muxed_id < $2)
        AND ($3::text IS NULL OR external_ref = $3)
        AND ($4::text IS NULL OR external_ref = $4 OR id = $6 OR muxed_id = $7)
        AND ($5::text IS NULL OR external_ref ILIKE '%' || $5 || '%' OR id = $6 OR muxed_id = $7)
      ORDER BY muxed_id DESC LIMIT $8`,
    [
      tenantId,
      params.before ?? null,
      params.externalRef ?? null,
      params.match ?? null,
      // LIKE wildcards in user input are literals.
      params.search?.replace(/[\\%_]/g, '\\$&') ?? null,
      ids?.id ?? null,
      ids?.muxedId ?? null,
      params.limit,
    ],
  );
  return rows.map(fromRow);
}

/** What else a text may stand for, besides a reference. */
async function identifiers(db: Queryable, tenantId: string, text: string) {
  if (isUuid(text)) return { id: text, muxedId: null };
  if (/^\d{1,20}$/.test(text)) return { id: null, muxedId: text };
  if (!isMuxedContract(text)) return null;
  const { base, muxedId } = parseAddress(text);
  const { account } = await getTenant(db, tenantId);
  return base === account ? { id: null, muxedId: muxedId!.toString() } : null;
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
