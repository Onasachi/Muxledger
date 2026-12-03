-- Every account that a customer holds gets a number at its business, as pooled customers have one:
-- sequential, with a random tail (packages/core/src/customers.ts). The account's own address with
-- that number is the address that the customer is given to be paid at: W... for a passkey account
-- (its C... and the number), M... for a wallet's (its G... and the number). What is paid there
-- arrives in their own account, and its deposit says the number. The number never changes.

-- Every business counts, with a pooled account or without.
INSERT INTO deposit_id_counters (tenant_id)
  SELECT t.id FROM tenants t
   WHERE NOT EXISTS (SELECT 1 FROM deposit_id_counters c WHERE c.tenant_id = t.id);

ALTER TABLE customer_accounts ADD COLUMN muxed_id NUMERIC(20, 0)
  CHECK (muxed_id <> 'NaN' AND muxed_id BETWEEN 0 AND 18446744073709551615);

-- The accounts made before, in the order they were made. (Of an account, nothing but its set-up
-- may change: this once, the migration may give it its number.)
ALTER TABLE customer_accounts DISABLE TRIGGER customer_accounts_identity;
DO $$
DECLARE
  a RECORD;
  n BIGINT;
BEGIN
  FOR a IN SELECT id, tenant_id FROM customer_accounts ORDER BY created_at, id LOOP
    UPDATE deposit_id_counters SET next = next + 1
     WHERE tenant_id = a.tenant_id
     RETURNING next - 1 INTO n;
    UPDATE customer_accounts
       SET muxed_id = n::numeric * 1000000000 + floor(random() * 1000000000)
     WHERE id = a.id;
  END LOOP;
END $$;
ALTER TABLE customer_accounts ENABLE TRIGGER customer_accounts_identity;

ALTER TABLE customer_accounts ALTER COLUMN muxed_id SET NOT NULL;
CREATE UNIQUE INDEX customer_accounts_number ON customer_accounts (tenant_id, muxed_id);
