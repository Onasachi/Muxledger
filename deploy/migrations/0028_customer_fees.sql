-- Who pays the network fees of what a business's customers pay out: the business, from its fee
-- account (as 0027 has it), or its customers, from their own accounts. Making an account, and adding
-- a backup device, the business pays either way: before a customer has an account there is nothing
-- to pay with, and a backup device is what keeps their money theirs.

CREATE TABLE network_fees (
  tenant_id UUID PRIMARY KEY REFERENCES tenants (id),
  paid_by TEXT NOT NULL CHECK (paid_by IN ('business', 'customer')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT network_fees_sane CHECK (updated_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
CREATE FUNCTION network_fees_touched() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER network_fees_touched BEFORE INSERT OR UPDATE ON network_fees
  FOR EACH ROW EXECUTE FUNCTION network_fees_touched();
CREATE TRIGGER network_fees_identity BEFORE UPDATE ON network_fees
  FOR EACH ROW EXECUTE FUNCTION identity_guard('paid_by', 'updated_at');
CREATE TRIGGER network_fees_keep BEFORE DELETE OR TRUNCATE ON network_fees
  FOR EACH STATEMENT EXECUTE FUNCTION keep();
CREATE TRIGGER short AFTER INSERT ON network_fees FOR EACH ROW
  WHEN (octet_length(NEW.paid_by) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON network_fees FOR EACH ROW
  WHEN (NEW.paid_by IS DISTINCT FROM OLD.paid_by AND octet_length(NEW.paid_by) > 200)
  EXECUTE FUNCTION too_long();

-- What a customer pays back of the network fee of a payment, in stroops of XLM. It is in what they
-- sign, and stays with it.
ALTER TABLE signing_requests ADD COLUMN network_fee NUMERIC(39, 0) CHECK (network_fee > 0);
ALTER TABLE signing_requests ADD CONSTRAINT signing_requests_fee_sane CHECK (network_fee <> 'NaN');

DROP TRIGGER signing_requests_identity ON signing_requests;
CREATE TRIGGER signing_requests_identity BEFORE UPDATE ON signing_requests
  FOR EACH ROW EXECUTE FUNCTION identity_guard('status', 'passkey_id', 'challenge', 'entry',
                                               'expiration_ledger', 'tx_hash', 'error',
                                               'updated_at', 'network_fee');

-- (As 0026 has it, and the fee too stays what was signed.)
CREATE OR REPLACE FUNCTION signing_request_forward() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'waiting' OR num_nonnulls(NEW.passkey_id, NEW.challenge, NEW.entry,
                                                NEW.expiration_ledger, NEW.tx_hash, NEW.error,
                                                NEW.network_fee) > 0
    THEN
      RAISE EXCEPTION 'a request starts out waiting, and nothing done'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF session_user = 'muxledger_sign'
       AND (NEW.kind <> 'add_device' OR NEW.expires_at > now() + interval '1 hour') THEN
      RAISE EXCEPTION 'the signing service asks for nothing but a backup device, for an hour'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status = 'waiting'
           AND NEW.status IN ('waiting', 'submitted', 'confirmed', 'failed', 'declined',
                              'cancelled', 'expired'))
          OR (OLD.status = 'submitted' AND NEW.status IN ('submitted', 'confirmed', 'failed'))) THEN
    RAISE EXCEPTION 'a request does not go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status <> 'waiting'
     AND (NEW.passkey_id IS DISTINCT FROM OLD.passkey_id
          OR NEW.challenge IS DISTINCT FROM OLD.challenge OR NEW.entry IS DISTINCT FROM OLD.entry
          OR NEW.expiration_ledger IS DISTINCT FROM OLD.expiration_ledger
          OR NEW.network_fee IS DISTINCT FROM OLD.network_fee) THEN
    RAISE EXCEPTION 'what was signed stays' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (CASE session_user
        WHEN 'muxledger_api' THEN NEW IS DISTINCT FROM OLD
          AND NOT (OLD.status = 'waiting' AND NEW.status = 'cancelled')
        WHEN 'muxledger_sign' THEN NEW.status = 'cancelled'
        ELSE false
      END) THEN
    RAISE EXCEPTION 'that is for the other side to do' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- (As 0022 has it, and the API records who chose who pays the network fees.)
CREATE OR REPLACE FUNCTION audit_log_sender() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_api' AND (NEW.actor !~ '^api_key:' OR NEW.action NOT IN
       ('withdrawals.paused','withdrawals.resumed','suspense.assigned','customer.active',
        'customer.disabled','network_fees.set')) THEN
    RAISE EXCEPTION '% is not done from here', NEW.action
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION network_fees_touched() FROM PUBLIC;
