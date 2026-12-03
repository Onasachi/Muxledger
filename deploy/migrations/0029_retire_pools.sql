-- The pooled account is retired. Businesses made from now on have none: their customers hold
-- accounts of their own (0026), which nobody else can move money out of. A business that has a
-- pooled account keeps it, and it keeps working until it is emptied; nothing here moves anybody's
-- money.

ALTER TABLE tenants ALTER COLUMN account_c DROP NOT NULL;
-- Without a pooled account there is nothing to pay out of, and no key to do it with.
ALTER TABLE tenants ADD CONSTRAINT tenants_pooled
  CHECK (account_c IS NOT NULL OR operator_key_ref IS NULL);

-- What onboarding makes for developers has no pooled account, and no payout key.
CREATE OR REPLACE FUNCTION onboarding_tenant_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_onboarding'
     AND (NEW.account_c IS NOT NULL OR NEW.operator_key_ref IS NOT NULL) THEN
    RAISE EXCEPTION 'a business made here has no pooled account: its customers hold their own'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
