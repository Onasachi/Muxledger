-- Services that stop payouts do so as themselves, whatever name they give.
CREATE OR REPLACE FUNCTION pause_withdrawals(tenant UUID, why TEXT, who TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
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
     AND (withdrawals_paused_at IS NULL
          OR (who = 'system' AND position(why IN withdrawals_paused_reason) = 0));
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, who, 'withdrawals.paused', jsonb_build_object('reason', why));
  RETURN true;
END $$;
