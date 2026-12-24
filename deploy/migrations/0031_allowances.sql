-- Allowances: a customer with a passkey account lets a business take up to a limit, to one address,
-- for as long as they like. They approve it once, on the signing page: it adds a rule to their own
-- account, whose only signer is a key of the business's (the spender, which MuxLedger never holds),
-- under the shared payout policy, which keeps the limits on the network. They end it in the same
-- way: they approve the removal of that rule.
--
-- Both are requests like the others: the API asks for them, the signing service sees them through.
-- An allowance is the request that added its rule; it is active once that is confirmed, with the
-- rule's ID, and ended once a request to end it is confirmed (or its time is up).
--
-- Rows from before have none of the new columns, and every old constraint holds for them as it did:
-- nothing is rewritten.

ALTER TABLE signing_requests DROP CONSTRAINT signing_requests_kind_check;
ALTER TABLE signing_requests ADD CONSTRAINT signing_requests_kind_check CHECK (
  kind IN ('set_up', 'payment', 'add_device', 'allowance', 'end_allowance'));

ALTER TABLE signing_requests
  -- Of an allowance: `amount` at most at a time, `per_period` at most in any `period_seconds`, to
  -- `destination` only, signed by `spender`, until `valid_until` if it has an end.
  ADD COLUMN per_period NUMERIC(39, 0) CHECK (per_period > 0),
  ADD COLUMN period_seconds INTEGER CHECK (period_seconds BETWEEN 3600 AND 31536000),
  ADD COLUMN spender TEXT CHECK (spender ~ '^G[A-Z2-7]{55}$'),
  ADD COLUMN valid_until TIMESTAMPTZ,
  -- The rule on the network: of an allowance, once it was added; of an end, the one it removes.
  ADD COLUMN rule_id INTEGER CHECK (rule_id > 0),
  -- Of an end: the allowance that it ends, of the same account.
  ADD COLUMN allowance_id UUID;

ALTER TABLE signing_requests ADD CONSTRAINT signing_requests_of_account
  UNIQUE (customer_account_id, id);
ALTER TABLE signing_requests ADD CONSTRAINT signing_requests_allowance_of
  FOREIGN KEY (customer_account_id, allowance_id) REFERENCES signing_requests (customer_account_id, id);
CREATE INDEX signing_requests_allowance ON signing_requests (allowance_id)
  WHERE allowance_id IS NOT NULL;

-- What each kind carries, and nothing else. A payment as before; an allowance its limits, and its
-- rule once confirmed (and only then); an end the allowance and the rule that it removes.
ALTER TABLE signing_requests DROP CONSTRAINT signing_requests_payment;
ALTER TABLE signing_requests ADD CONSTRAINT signing_requests_payment CHECK (CASE kind
  WHEN 'payment' THEN num_nulls(asset_id, amount, destination) = 0
    AND num_nonnulls(per_period, period_seconds, spender, valid_until, rule_id, allowance_id) = 0
  WHEN 'allowance' THEN
    num_nulls(asset_id, amount, destination, per_period, period_seconds, spender) = 0
    AND allowance_id IS NULL AND per_period >= amount
    AND (rule_id IS NOT NULL) = (status = 'confirmed')
  WHEN 'end_allowance' THEN num_nulls(allowance_id, rule_id) = 0
    AND num_nonnulls(asset_id, amount, destination, per_period, period_seconds, spender,
                     valid_until) = 0
  ELSE num_nonnulls(asset_id, amount, destination, per_period, period_seconds, spender,
                    valid_until, rule_id, allowance_id) = 0
  END);
ALTER TABLE signing_requests ADD CONSTRAINT signing_requests_allowance_sane CHECK (
  per_period <> 'NaN' AND valid_until > created_at
  AND valid_until BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z');

-- (As 0028 has it, and the signing service writes down the rule that an allowance added.)
DROP TRIGGER signing_requests_identity ON signing_requests;
CREATE TRIGGER signing_requests_identity BEFORE UPDATE ON signing_requests
  FOR EACH ROW EXECUTE FUNCTION identity_guard('status', 'passkey_id', 'challenge', 'entry',
                                               'expiration_ledger', 'tx_hash', 'error',
                                               'updated_at', 'network_fee', 'rule_id');

-- (As 0028 has it; a request starts out without a rule unless it ends one, and the rule of an
-- allowance is written down once.)
CREATE OR REPLACE FUNCTION signing_request_forward() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'waiting' OR num_nonnulls(NEW.passkey_id, NEW.challenge, NEW.entry,
                                                NEW.expiration_ledger, NEW.tx_hash, NEW.error,
                                                NEW.network_fee) > 0
       OR (NEW.kind <> 'end_allowance' AND NEW.rule_id IS NOT NULL)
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
  IF NEW.rule_id IS DISTINCT FROM OLD.rule_id
     AND (NEW.kind <> 'allowance' OR OLD.rule_id IS NOT NULL) THEN
    RAISE EXCEPTION 'the rule of an allowance is written down once'
      USING ERRCODE = 'integrity_constraint_violation';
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

-- An end is asked for an allowance that is active, and removes its rule, and no other.
CREATE FUNCTION allowance_end_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM signing_requests a
        WHERE a.id = NEW.allowance_id AND a.tenant_id = NEW.tenant_id
          AND a.customer_account_id = NEW.customer_account_id AND a.kind = 'allowance'
          AND a.status = 'confirmed' AND a.rule_id = NEW.rule_id
          AND (a.valid_until IS NULL OR a.valid_until > now()))
     OR EXISTS (
       SELECT 1 FROM signing_requests e
        WHERE e.allowance_id = NEW.allowance_id AND e.kind = 'end_allowance'
          AND e.status = 'confirmed') THEN
    RAISE EXCEPTION 'only an allowance that is active is ended, by removing its own rule'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER signing_requests_end BEFORE INSERT ON signing_requests
  FOR EACH ROW WHEN (NEW.kind = 'end_allowance') EXECUTE FUNCTION allowance_end_guard();

-- (As 0027 has it, and the signing service reports allowances.)
CREATE OR REPLACE FUNCTION outbox_sender() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT (CASE session_user
       WHEN 'muxledger_api' THEN NEW.event_type = 'deposit.credited'
       WHEN 'muxledger_ingestor' THEN NEW.event_type IN
         ('deposit.credited','deposit.suspense','withdrawal.confirmed','outflow.unexpected',
          'deposit.received')
       WHEN 'muxledger_withdrawals' THEN NEW.event_type IN
         ('withdrawal.failed','outflow.unexpected')
       WHEN 'muxledger_reconciler' THEN NEW.event_type = 'reconciliation.mismatch'
       WHEN 'muxledger_webhooks' THEN false
       WHEN 'muxledger_sign' THEN NEW.event_type IN
         ('account.ready','payment.confirmed','payment.failed','payment.declined','device.added',
          'fees.low','allowance.active','allowance.ended','allowance.declined','allowance.failed')
       ELSE true
     END) THEN
    RAISE EXCEPTION '% cannot be reported from here', NEW.event_type
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.subject IS NOT NULL OR NEW.event_id IS NULL
     OR session_user IN ('muxledger_api','muxledger_ingestor','muxledger_withdrawals',
                         'muxledger_reconciler','muxledger_sign') THEN
    NEW.event_id := event_name(NEW.tenant_id, NEW.event_type,
                               COALESCE(NEW.subject, gen_random_uuid()::text));
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION allowance_end_guard() FROM PUBLIC;
