-- No money leaves before it is shown to exist.
--
-- A payout is signed only after the books were found to equal the chain at or after the
-- ledger that ingestion had reached when the payout was requested. Everything the payout
-- could have been funded from is at or before that ledger, so a deposit that was invented
-- by a wrong RPC, or credited twice by a bug, is noticed before it can be spent.

-- The latest ledger at which the books of an asset were found to equal the chain. Kept
-- apart from the history in `reconciliations`, because it moves with every payout.
CREATE TABLE books_proofs (
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  asset_id    UUID NOT NULL,
  ledger_seq  BIGINT NOT NULL,
  balance     NUMERIC(39,0) NOT NULL,                     -- of the pool, according to both
  proven_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, asset_id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id)
);
INSERT INTO books_proofs (tenant_id, asset_id, ledger_seq, balance, proven_at)
SELECT DISTINCT ON (tenant_id, asset_id) tenant_id, asset_id, ledger_seq, on_chain, created_at
  FROM reconciliations WHERE status = 'ok'
 ORDER BY tenant_id, asset_id, ledger_seq DESC;

CREATE FUNCTION books_proven(tenant UUID, asset UUID, since BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM books_proofs
     WHERE tenant_id = tenant AND asset_id = asset AND ledger_seq >= since
  )
$$;

-- A proof can only move forward.
CREATE FUNCTION books_proof_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ledger_seq < OLD.ledger_seq
     OR (NEW.tenant_id, NEW.asset_id) IS DISTINCT FROM (OLD.tenant_id, OLD.asset_id) THEN
    RAISE EXCEPTION 'proofs only move forward' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER books_proof_guard BEFORE UPDATE ON books_proofs
  FOR EACH ROW EXECUTE FUNCTION books_proof_guard();

-- What "ok" means is not up to the application either.
ALTER TABLE reconciliations ADD CONSTRAINT ok_means_equal
  CHECK (status <> 'ok' OR on_chain = ledger_total);
CREATE TRIGGER reconciliations_fixed BEFORE UPDATE ON reconciliations
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();

ALTER TABLE withdrawals ADD COLUMN requested_ledger BIGINT NOT NULL DEFAULT 0;

-- Filled in here, so that no application code can claim an earlier ledger.
CREATE FUNCTION withdrawal_requested_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.requested_ledger <> OLD.requested_ledger THEN
      RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT ledger_seq INTO NEW.requested_ledger
    FROM ingest_cursor WHERE tenant_id = NEW.tenant_id AND stream = 'main';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant % is not being followed', NEW.tenant_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_requested_ledger BEFORE INSERT OR UPDATE ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawal_requested_ledger();
