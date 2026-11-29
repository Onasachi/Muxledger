-- A payout that was made is not refunded by a database that has forgotten it.
--
-- A replica that takes over, or a backup, may list a payout as not signed although it was, and
-- the signature may still be valid. Signing again is harmless: the nonce is the same. Giving
-- up, and releasing the hold, is not. So a payout fails only if the chain says that its nonce
-- was not spent, ingestion has got there, and nothing that was forgotten can still be valid.

-- Whether this is the database that it was: every promotion and every restore from a log
-- starts a new timeline, and every restore from a dump is another cluster.
CREATE FUNCTION current_lineage() RETURNS TEXT LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN (SELECT system_identifier FROM pg_control_system()) || '/'
         || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8);
EXCEPTION WHEN OTHERS THEN
  RETURN 'unknown';                                       -- not every host of Postgres says
END $$;
ALTER TABLE deployment ADD COLUMN lineage TEXT NOT NULL DEFAULT current_lineage();

-- The chain tip when ingestion was last far behind, or when this database was last found to
-- be another one. What was forgotten was signed before that.
ALTER TABLE ingest_cursor ADD COLUMN behind_ledger BIGINT;

CREATE FUNCTION lineage_is_known() RETURNS BOOLEAN LANGUAGE sql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM deployment WHERE lineage <> current_lineage())
$$;

CREATE FUNCTION notice_lineage(tip BIGINT) RETURNS BOOLEAN LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  before TEXT;
BEGIN
  SELECT lineage INTO before FROM deployment FOR UPDATE;
  IF NOT FOUND OR before = current_lineage() THEN
    RETURN false;
  END IF;
  UPDATE ingest_cursor SET behind_ledger = GREATEST(behind_ledger, tip) WHERE stream = 'main';
  UPDATE deployment SET lineage = current_lineage();
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  SELECT id, 'system', 'database.replaced',
         jsonb_build_object('before', before, 'after', current_lineage(), 'ledger', tip)
    FROM tenants;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION notice_lineage(BIGINT) FROM PUBLIC;
