-- The chain itself refuses to pay a withdrawal twice.
--
-- Every withdrawal has one nonce, derived from what identifies it, and every signature that
-- is ever made for it uses that nonce. The chain spends a nonce once. So even a second
-- signature that should not exist (made by a replica that lost the last seconds, by a
-- restored backup, or because an RPC hid the first payout) cannot pay again, for as long
-- as the chain remembers the nonce.

-- Nonces are public. Without a secret in them, anyone could confirm a guess at the
-- idempotency key of a payout, which often is an order number.
ALTER TABLE tenants ADD COLUMN nonce_key BYTEA NOT NULL
  DEFAULT uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());

ALTER TABLE withdrawals ADD COLUMN nonce BIGINT;
UPDATE withdrawals w SET nonce = COALESCE(
  (SELECT a.nonce FROM withdrawal_attempts a WHERE a.withdrawal_id = w.id
    ORDER BY a.created_at DESC LIMIT 1),
  ('x' || substr(md5(w.id::text), 1, 16))::bit(64)::bigint);
ALTER TABLE withdrawals
  ALTER COLUMN nonce SET NOT NULL,
  ADD UNIQUE (tenant_id, nonce),
  ADD UNIQUE (tenant_id, id, nonce);

ALTER TABLE withdrawal_attempts
  DROP CONSTRAINT withdrawal_attempts_tenant_id_nonce_key,
  -- Where the chain was when this was signed. It cannot have landed before.
  ADD COLUMN signed_ledger BIGINT NOT NULL DEFAULT 0,
  -- A ledger after its expiry at which the chain said that its nonce was not spent.
  ADD COLUMN unspent_ledger BIGINT,
  -- Or whoever took responsibility for saying so.
  ADD COLUMN declared_by TEXT,
  ADD CONSTRAINT dead_means_unspent CHECK (
    state <> 'dead' OR declared_by IS NOT NULL
      OR COALESCE(unspent_ledger >= expiration_ledger, false)) NOT VALID,
  ADD FOREIGN KEY (tenant_id, withdrawal_id, nonce)
    REFERENCES withdrawals (tenant_id, id, nonce) NOT VALID;

-- What the transaction of an outflow spent.
ALTER TABLE chain_events ADD COLUMN spent_nonces BIGINT[];
CREATE INDEX chain_events_unexpected ON chain_events (tenant_id, id) WHERE status = 'unexpected';

CREATE OR REPLACE FUNCTION withdrawal_requested_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.requested_ledger <> OLD.requested_ledger OR NEW.nonce <> OLD.nonce THEN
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
