-- Entries are numbered while their account is locked, since 0007. Before that, two that were
-- written at the same time could be numbered the other way round. `verify` expects order from
-- here on.
DO $$
DECLARE
  last BIGINT;
BEGIN
  SELECT COALESCE(max(id), 0) INTO last FROM (
    SELECT id, balance_after,
           sum(amount) OVER (PARTITION BY account_id ORDER BY id) AS running
      FROM ledger_entries) q
   WHERE balance_after <> running;
  EXECUTE format('CREATE FUNCTION first_ordered_entry() RETURNS BIGINT LANGUAGE sql IMMUTABLE
                  SET search_path = pg_catalog, public, pg_temp AS %L',
                 format('SELECT %s::bigint', last + 1));
END $$;

-- What an RPC may claim in one go is not granted again with every page.
ALTER TABLE ingest_cursor ADD COLUMN slack NUMERIC NOT NULL DEFAULT 20;

-- A proof is about ledgers that were read. One from a time that has not come yet, because an
-- RPC was believed too much, neither proves nor refutes anything.
CREATE OR REPLACE FUNCTION books_proven(tenant UUID, asset UUID, since BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM books_proofs p
      JOIN event_audits e ON e.tenant_id = p.tenant_id AND e.asset_id = p.asset_id
      JOIN ingest_cursor c ON c.tenant_id = p.tenant_id AND c.stream = 'main'
     WHERE p.tenant_id = tenant AND p.asset_id = asset
       AND p.ledger_seq >= since AND p.ledger_seq > p.refuted_ledger
       AND p.ledger_seq <= c.ledger_seq
       AND e.ledger_seq >= since
  )
$$;

-- Both move forward, unless ingestion was moved back, and then no further than that.
CREATE OR REPLACE FUNCTION books_proof_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  reached BIGINT;
BEGIN
  IF (NEW.tenant_id, NEW.asset_id) IS DISTINCT FROM (OLD.tenant_id, OLD.asset_id) THEN
    RAISE EXCEPTION 'proofs cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.ledger_seq < OLD.ledger_seq OR NEW.refuted_ledger < OLD.refuted_ledger THEN
    SELECT ledger_seq INTO reached FROM ingest_cursor
     WHERE tenant_id = NEW.tenant_id AND stream = 'main';
    IF session_user = 'muxledger_reconciler'
       OR (NEW.ledger_seq, NEW.refuted_ledger)
          IS DISTINCT FROM (LEAST(OLD.ledger_seq, reached), LEAST(OLD.refuted_ledger, reached)) THEN
      RAISE EXCEPTION 'proofs only move forward' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- An alert while payouts are stopped already is an alert. Whoever is about to start them again
-- has not seen it.
CREATE OR REPLACE FUNCTION pause_withdrawals(tenant UUID, why TEXT, who TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE tenants
     SET withdrawals_paused_at = clock_timestamp(),
         withdrawals_paused_reason = CASE
           WHEN withdrawals_paused_at IS NULL THEN why
           ELSE left(withdrawals_paused_reason || '; ' || why, 1000) END
   WHERE id = tenant
     AND (withdrawals_paused_at IS NULL
          OR (who = 'system' AND position(why IN withdrawals_paused_reason) = 0));
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, who, 'withdrawals.paused', jsonb_build_object('reason', why));
  RETURN true;
END $$;
