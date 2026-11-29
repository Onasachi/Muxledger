-- What payouts wait for, and for how long.

-- ---------------------------------------------------------------- ledgers that have not come

-- The last movement of an asset in the books, not counting what was undone.
CREATE INDEX chain_events_moved ON chain_events (asset_id, ledger_seq)
  WHERE status IN ('credited','suspense','settled','unexpected');
CREATE FUNCTION last_movement(asset UUID) RETURNS BIGINT LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT ledger_seq FROM chain_events
   WHERE asset_id = asset AND status IN ('credited','suspense','settled','unexpected')
   ORDER BY ledger_seq DESC LIMIT 1
$$;

-- Everything that a payout can be paid from is on the chain at or before this ledger: where
-- ingestion is, or the last movement in the books, if that is later. If an RPC claimed ledgers
-- that had not closed, and was put right, it does not wait for them.
CREATE OR REPLACE FUNCTION withdrawal_requested_ledger() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  reached BIGINT;
  latest BIGINT;
  opened BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.nonce <> OLD.nonce THEN
    RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.requested_ledger = OLD.requested_ledger THEN
    RETURN NEW;
  END IF;
  SELECT ledger_seq, latest_ledger INTO reached, latest
    FROM ingest_cursor WHERE tenant_id = NEW.tenant_id AND stream = 'main';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant % is not being followed', NEW.tenant_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.requested_ledger := GREATEST(reached, last_movement(NEW.asset_id));
    RETURN NEW;
  END IF;
  SELECT opening_ledger INTO opened FROM assets WHERE id = NEW.asset_id;
  IF NEW.requested_ledger > OLD.requested_ledger
     OR NEW.requested_ledger < GREATEST(latest, opened, last_movement(NEW.asset_id)) THEN
    RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- databases that forgot

-- Whether this is the database that it was: every promotion and every restore from a log
-- starts a new timeline, a restore from a dump is another cluster, or another database or
-- another table in the same one.
DO $$
DECLARE
  before TEXT := current_lineage();
BEGIN
  CREATE OR REPLACE FUNCTION current_lineage() RETURNS TEXT LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $f$
  DECLARE
    cluster TEXT := 'unknown';                            -- not every host of Postgres says
    timeline TEXT := 'unknown';
  BEGIN
    BEGIN
      cluster := (SELECT system_identifier FROM pg_control_system());
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    BEGIN
      timeline := substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8);
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    RETURN concat_ws('/', cluster, timeline,
      (SELECT oid FROM pg_database WHERE datname = current_database()),
      'public.deployment'::regclass::oid);
  END $f$;
  UPDATE deployment SET lineage = current_lineage() WHERE lineage = before;
END $$;

-- The chain tip as anybody has seen it: one RPC may be behind another.
CREATE OR REPLACE FUNCTION notice_lineage(tip BIGINT) RETURNS BOOLEAN LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  before TEXT;
BEGIN
  SELECT lineage INTO before FROM deployment FOR UPDATE;
  IF NOT FOUND OR before = current_lineage() THEN
    RETURN false;
  END IF;
  UPDATE ingest_cursor SET behind_ledger = GREATEST(behind_ledger, tip, latest_ledger, ledger_seq)
   WHERE stream = 'main';
  UPDATE deployment SET lineage = current_lineage();
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  SELECT id, 'system', 'database.replaced',
         jsonb_build_object('before', before, 'after', current_lineage(), 'ledger', tip)
    FROM tenants;
  RETURN true;
END $$;

-- Whoever reads the chain does not decide for how long what was forgotten still matters.
CREATE FUNCTION ingest_cursor_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.tenant_id, NEW.stream) IS DISTINCT FROM (OLD.tenant_id, OLD.stream) THEN
    RAISE EXCEPTION 'cursors cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF session_user = 'muxledger_ingestor' THEN
    NEW.behind_ledger := GREATEST(OLD.behind_ledger, NEW.behind_ledger);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ingest_cursor_guard BEFORE UPDATE ON ingest_cursor
  FOR EACH ROW EXECUTE FUNCTION ingest_cursor_guard();

-- ---------------------------------------------------------------- the breaker

-- Whoever stops payouts while they are stopped already has a reason of their own, and whoever
-- is about to start them again has not seen it.
CREATE OR REPLACE FUNCTION pause_withdrawals(tenant UUID, why TEXT, who TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET enable_seqscan = off SET plan_cache_mode = force_custom_plan AS $$
BEGIN
  IF session_user IN ('muxledger_ingestor','muxledger_withdrawals','muxledger_reconciler') THEN
    who := 'system';
  END IF;
  UPDATE tenants
     SET withdrawals_paused_at = clock_timestamp(),
         withdrawals_paused_reason = CASE
           WHEN withdrawals_paused_at IS NULL THEN why
           ELSE left(withdrawals_paused_reason || '; ' || why, 1000) END
   WHERE id = tenant
     AND (withdrawals_paused_at IS NULL OR position(why IN withdrawals_paused_reason) = 0);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, who, 'withdrawals.paused', jsonb_build_object('reason', why));
  RETURN true;
END $$;

-- Assets of which more was promised to customers than there is: money left that nobody has
-- been charged for, or never came and was spent.
CREATE FUNCTION shortfalls(tenant UUID) RETURNS TABLE (code TEXT, contract TEXT, short NUMERIC)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT s.code, s.contract_c, w.amount - a.balance
    FROM assets s
    JOIN ledger_accounts a ON a.tenant_id = s.tenant_id AND a.asset_id = s.id AND a.kind = 'suspense'
   CROSS JOIN LATERAL (
     -- What waits to be assigned belongs to whoever sent it.
     SELECT COALESCE(sum(c.amount), 0) AS amount FROM chain_events c
      WHERE c.tenant_id = s.tenant_id AND c.asset_id = s.id AND c.direction = 'in'
        AND c.status = 'suspense') w
   WHERE s.tenant_id = tenant AND a.balance < w.amount
   ORDER BY s.code, s.contract_c
$$;

-- Nobody but somebody at the command line starts them again while the books are wrong.
CREATE OR REPLACE FUNCTION tenant_resume_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
BEGIN
  IF OLD.withdrawals_paused_at IS NULL OR NEW.withdrawals_paused_at IS NOT NULL
     OR session_user <> 'muxledger_api' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
       SELECT 1 FROM assets a CROSS JOIN LATERAL (
         SELECT status FROM reconciliations r
          WHERE r.tenant_id = a.tenant_id AND r.asset_id = a.id ORDER BY r.id DESC LIMIT 1) last
        WHERE a.tenant_id = NEW.id AND last.status = 'mismatch') THEN
    RAISE EXCEPTION 'the books do not match the chain' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM shortfalls(NEW.id)) THEN
    RAISE EXCEPTION 'more is promised than there is' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ingest_cursor_guard() FROM PUBLIC;
