-- A proof does not outlive a later mismatch.
--
-- Once the books were found wrong at a ledger, only a proof for a later ledger counts,
-- whoever recorded what in between.
ALTER TABLE books_proofs ADD COLUMN refuted_ledger BIGINT NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION books_proven(tenant UUID, asset UUID, since BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM books_proofs
     WHERE tenant_id = tenant AND asset_id = asset
       AND ledger_seq >= since AND ledger_seq > refuted_ledger
  )
$$;

CREATE OR REPLACE FUNCTION books_proof_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ledger_seq < OLD.ledger_seq OR NEW.refuted_ledger < OLD.refuted_ledger
     OR (NEW.tenant_id, NEW.asset_id) IS DISTINCT FROM (OLD.tenant_id, OLD.asset_id) THEN
    RAISE EXCEPTION 'proofs only move forward' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- An RPC that is stuck reports that it has caught up. Clocks tell the difference.
ALTER TABLE ingest_cursor
  ADD COLUMN latest_closed_at TIMESTAMPTZ,                -- when the chain tip closed, says the RPC
  ADD COLUMN advanced_at      TIMESTAMPTZ;                -- when the chain tip last moved, by our clock
