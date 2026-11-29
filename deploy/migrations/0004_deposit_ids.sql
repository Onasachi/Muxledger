-- A deposit ID is never issued twice, not even by a database that has forgotten it.
--
-- IDs are a sequence with a random tail. A database that was restored, or a replica that
-- took over, continues the sequence from where it remembers, but the tails differ, so
-- nobody gets an address that somebody else is being paid at.
--
-- The counter is a table of its own, so that creating customers does not lock the tenant.
CREATE TABLE deposit_id_counters (
  tenant_id  UUID PRIMARY KEY REFERENCES tenants(id),
  next       BIGINT NOT NULL DEFAULT 1 CHECK (next BETWEEN 1 AND 18446744073)
);
INSERT INTO deposit_id_counters (tenant_id, next)
  SELECT id, LEAST(next_muxed_id, 18446744073) FROM tenants;
ALTER TABLE tenants DROP COLUMN next_muxed_id;

CREATE FUNCTION deposit_id_counter_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.next < OLD.next OR NEW.tenant_id <> OLD.tenant_id THEN
    RAISE EXCEPTION 'deposit IDs only move forward' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deposit_id_counter_guard BEFORE UPDATE ON deposit_id_counters
  FOR EACH ROW EXECUTE FUNCTION deposit_id_counter_guard();
