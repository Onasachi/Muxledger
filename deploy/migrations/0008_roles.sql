-- Services need less than everything.
--
-- `muxledger migrate` grants the roles muxledger_app and muxledger_webhooks, if they exist,
-- what the services need, and no more: see packages/core/src/grants.ts. For that, what only
-- triggers may do has to run with the rights of whoever owns the tables.
ALTER FUNCTION ledger_entry_apply() SECURITY DEFINER SET search_path = pg_catalog, public;
ALTER FUNCTION ledger_entry_applied() SECURITY DEFINER SET search_path = pg_catalog, public;
ALTER FUNCTION withdrawal_held() SECURITY DEFINER SET search_path = pg_catalog, public;

-- The last entry before which none can appear any more. Waits for whoever is writing, and
-- lets nobody start, for a moment.
CREATE FUNCTION last_settled_entry() RETURNS BIGINT LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public SET lock_timeout = '5s' AS $$
DECLARE
  last BIGINT;
BEGIN
  LOCK TABLE ledger_entries IN SHARE MODE;
  SELECT COALESCE(max(id), 0) INTO last FROM ledger_entries;
  RETURN last;
END $$;
