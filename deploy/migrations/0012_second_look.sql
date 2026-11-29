-- Every event is looked at twice before money moves because of it.
--
-- That the books equal the balance of the pool does not say that they are right. An RPC that
-- says that a deposit was for somebody else, or that makes up two events which cancel out,
-- leaves the total as it is. So the reconciler compares the events themselves with what its
-- own RPC says, and a payout waits for that, too. And what a service may write is tied to
-- what happened: an entry to an event, an event to a ledger that has not been compared yet.

-- ---------------------------------------------------------------- events

-- The ledger up to which the events of an asset were found to be the ones on the chain.
CREATE TABLE event_audits (
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  asset_id     UUID NOT NULL,
  ledger_seq   BIGINT NOT NULL,
  compared_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, asset_id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id)
);
CREATE TRIGGER event_audits_keep BEFORE DELETE OR TRUNCATE ON event_audits
  FOR EACH STATEMENT EXECUTE FUNCTION keep();
CREATE TRIGGER event_audits_identity BEFORE UPDATE ON event_audits
  FOR EACH ROW EXECUTE FUNCTION identity_guard('ledger_seq', 'compared_at');

-- What was proven before is taken as it is: RPCs forget events after a week.
INSERT INTO event_audits (tenant_id, asset_id, ledger_seq)
SELECT a.tenant_id, a.id, GREATEST(a.opening_ledger, COALESCE(p.ledger_seq, 0))
  FROM assets a LEFT JOIN books_proofs p ON p.tenant_id = a.tenant_id AND p.asset_id = a.id;

CREATE FUNCTION asset_event_audit() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO event_audits (tenant_id, asset_id, ledger_seq)
  VALUES (NEW.tenant_id, NEW.id, NEW.opening_ledger);
  RETURN NULL;
END $$;
CREATE TRIGGER asset_event_audit AFTER INSERT ON assets
  FOR EACH ROW EXECUTE FUNCTION asset_event_audit();

-- An event is booked as what it is.
CREATE FUNCTION chain_event_booked() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  asset assets;
  compared BIGINT;
BEGIN
  SELECT * INTO asset FROM assets WHERE id = NEW.asset_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND OR asset.contract_c <> NEW.token_c THEN
    RAISE EXCEPTION 'event % is not of that asset', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- The ID says which ledger it is from.
  IF NEW.event_id !~ '^\d{19}-\d{10}$'
     OR (split_part(NEW.event_id, '-', 1)::bigint >> 32) <> NEW.ledger_seq THEN
    RAISE EXCEPTION 'event % is not of ledger %', NEW.event_id, NEW.ledger_seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Moves nothing.
  IF NEW.status = 'ignored' THEN
    RETURN NEW;
  END IF;

  -- The reconciler, when it compares, waits for whoever has got past this, and nobody gets
  -- past it meanwhile.
  SELECT ledger_seq INTO compared FROM event_audits
   WHERE tenant_id = NEW.tenant_id AND asset_id = NEW.asset_id FOR SHARE;
  IF NEW.ledger_seq <= compared AND NOT EXISTS (
       SELECT 1 FROM chain_events
        WHERE tenant_id = NEW.tenant_id AND event_id = NEW.event_id
          AND direction = NEW.direction AND status <> 'void') THEN
    RAISE EXCEPTION 'ledger % was compared with the chain, and has no event %',
      NEW.ledger_seq, NEW.event_id USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF NEW.resolved_at IS NOT NULL OR NOT COALESCE(CASE NEW.status
       WHEN 'credited' THEN NEW.direction = 'in' AND NEW.withdrawal_id IS NULL AND EXISTS (
         SELECT 1 FROM customers WHERE id = NEW.customer_id AND tenant_id = NEW.tenant_id
            AND muxed_id = NEW.to_muxed_id)
       WHEN 'suspense' THEN NEW.direction = 'in' AND NEW.customer_id IS NULL
                            AND NEW.withdrawal_id IS NULL
       WHEN 'unexpected' THEN NEW.direction = 'out' AND NEW.customer_id IS NULL
                              AND NEW.withdrawal_id IS NULL
       WHEN 'settled' THEN NEW.direction = 'out' AND EXISTS (
         SELECT 1 FROM withdrawals w
          WHERE w.id = NEW.withdrawal_id AND w.tenant_id = NEW.tenant_id
            AND w.asset_id = NEW.asset_id AND w.amount = NEW.amount
            AND w.customer_id = NEW.customer_id AND w.nonce = ANY (NEW.spent_nonces)
            AND w.destination_base =
                CASE NEW.event_type WHEN 'burn' THEN asset.issuer ELSE NEW.to_addr END)
     END, false) THEN
    RAISE EXCEPTION 'event % cannot be %', NEW.event_id, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chain_event_booked BEFORE INSERT ON chain_events
  FOR EACH ROW EXECUTE FUNCTION chain_event_booked();

CREATE OR REPLACE FUNCTION chain_event_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.event_id, NEW.direction, NEW.event_type, NEW.ledger_seq,
      NEW.tx_hash, NEW.op_index, NEW.event_index, NEW.token_c, NEW.asset_id, NEW.from_addr,
      NEW.to_addr, NEW.amount, NEW.to_muxed_id, NEW.withdrawal_id, NEW.spent_nonces)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.event_id, OLD.direction, OLD.event_type, OLD.ledger_seq,
      OLD.tx_hash, OLD.op_index, OLD.event_index, OLD.token_c, OLD.asset_id, OLD.from_addr,
      OLD.to_addr, OLD.amount, OLD.to_muxed_id, OLD.withdrawal_id, OLD.spent_nonces) THEN
    RAISE EXCEPTION 'chain events cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.status, NEW.customer_id) IS DISTINCT FROM (OLD.status, OLD.customer_id)
     AND NOT (OLD.status = 'suspense' AND NEW.status = 'credited' AND NEW.customer_id IS NOT NULL
              AND NEW.resolved_at IS NOT NULL)
     AND NOT (OLD.status IN ('credited','suspense','settled','unexpected')
              AND NEW.status = 'void' AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id
              -- That takes somebody at the command line, who asks the chain.
              AND session_user <> 'muxledger_api')
  THEN
    RAISE EXCEPTION 'chain event % is %, and stays so', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- entries

-- Whether an entry is what follows from what happened, and whoever writes it may.
CREATE FUNCTION entry_follows(e ledger_entries, account ledger_accounts) RETURNS BOOLEAN
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c chain_events;
  w withdrawals;
  t transfers;
BEGIN
  IF (session_user = 'muxledger_ingestor'
        AND e.reason NOT IN ('deposit','outflow','withdrawal','fee'))
     OR (session_user = 'muxledger_api' AND e.reason NOT IN ('transfer','assignment')) THEN
    RETURN false;
  END IF;
  -- Corrections, made by somebody at the command line, and audited.
  IF e.reason IN ('opening','adjust','void') THEN
    RETURN true;
  END IF;
  -- Once. (The account is locked, so nobody else is adding the same at this moment.)
  IF EXISTS (SELECT 1 FROM ledger_entries x
              WHERE x.ref_type = e.ref_type AND x.ref_id = e.ref_id
                AND x.account_id = e.account_id AND x.reason = e.reason) THEN
    RETURN false;
  END IF;

  IF e.reason IN ('deposit','outflow','assignment') THEN
    IF e.ref_type IS DISTINCT FROM 'chain_event' OR e.ref_id !~ '^\d{1,18}$' THEN
      RETURN false;
    END IF;
    SELECT * INTO c FROM chain_events
     WHERE id = e.ref_id::bigint AND tenant_id = e.tenant_id AND asset_id = account.asset_id;
    RETURN COALESCE(CASE e.reason
      WHEN 'deposit' THEN c.direction = 'in' AND e.ledger_seq = c.ledger_seq AND (
           (account.kind = 'world' AND e.amount = -c.amount
              AND c.status IN ('credited','suspense'))
        OR (account.kind = 'suspense' AND e.amount = c.amount AND c.status = 'suspense')
        OR (account.kind = 'customer' AND e.amount = c.amount AND c.status = 'credited'
              AND c.resolved_at IS NULL AND c.customer_id = account.customer_id))
      WHEN 'outflow' THEN c.direction = 'out' AND c.status = 'unexpected'
        AND e.ledger_seq = c.ledger_seq AND (
           (account.kind = 'world' AND e.amount = c.amount)
        OR (account.kind = 'suspense' AND e.amount = -c.amount))
      WHEN 'assignment' THEN c.direction = 'in' AND c.status = 'credited'
        AND c.resolved_at IS NOT NULL AND (
           (account.kind = 'suspense' AND e.amount = -c.amount)
        OR (account.kind = 'customer' AND e.amount = c.amount
              AND c.customer_id = account.customer_id))
    END, false);
  END IF;

  IF e.reason IN ('withdrawal','fee') THEN
    IF e.ref_type IS DISTINCT FROM 'withdrawal'
       OR e.ref_id !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
      RETURN false;
    END IF;
    SELECT * INTO w FROM withdrawals
     WHERE id = e.ref_id::uuid AND tenant_id = e.tenant_id AND asset_id = account.asset_id;
    RETURN COALESCE(w.status = 'confirmed' AND CASE e.reason
      WHEN 'withdrawal' THEN e.ledger_seq = w.settled_ledger AND (
           (account.id = w.account_id AND e.amount = -w.amount)
        OR (account.kind = 'world' AND e.amount = w.amount))
      WHEN 'fee' THEN (account.id = w.account_id AND e.amount = -w.fee)
                   OR (account.kind = 'fees' AND e.amount = w.fee)
    END, false);
  END IF;

  IF e.reason = 'transfer' THEN
    IF e.ref_type IS DISTINCT FROM 'transfer' OR e.ref_id IS DISTINCT FROM e.txn_id::text THEN
      RETURN false;
    END IF;
    SELECT * INTO t FROM transfers
     WHERE id = e.txn_id AND tenant_id = e.tenant_id AND asset_id = account.asset_id;
    RETURN COALESCE(
      (e.amount = t.amount AND account.customer_id = t.to_customer_id)
      OR (e.amount = -t.amount AND CASE WHEN t.from_customer_id IS NULL THEN account.kind = 'fees'
                                        ELSE account.customer_id = t.from_customer_id END), false);
  END IF;
  RETURN false;
END $$;

CREATE OR REPLACE FUNCTION ledger_entry_apply() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  account ledger_accounts;
BEGIN
  SELECT * INTO account FROM ledger_accounts
   WHERE id = NEW.account_id AND tenant_id = NEW.tenant_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger account % does not belong to tenant %', NEW.account_id, NEW.tenant_id;
  END IF;
  -- Only the chain moves `world`, and only what came from the chain is stamped with a ledger.
  IF account.kind = 'world' AND (NEW.ledger_seq IS NULL
       OR NEW.reason NOT IN ('deposit','withdrawal','outflow','opening','void')) THEN
    RAISE EXCEPTION 'world cannot be moved by %', NEW.reason
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NOT entry_follows(NEW, account) THEN
    RAISE EXCEPTION 'nothing happened that this % of % follows from', NEW.reason, NEW.amount
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Numbered while the account is locked, so that entries are in the order of balances.
  NEW.id := nextval('ledger_entries_id_seq');
  NEW.balance_after := account.balance + NEW.amount;
  NEW.hash := ledger_entry_hash(account.head, NEW);
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- payouts

-- Everything that a payout can be paid from is on the chain at or before this ledger: where
-- ingestion is, or the last movement in the books, if that is later.
CREATE OR REPLACE FUNCTION withdrawal_requested_ledger() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  reached BIGINT;
  moved BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.requested_ledger <> OLD.requested_ledger OR NEW.nonce <> OLD.nonce THEN
      RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT ledger_seq INTO reached
    FROM ingest_cursor WHERE tenant_id = NEW.tenant_id AND stream = 'main';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant % is not being followed', NEW.tenant_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT ledger_seq INTO moved FROM ledger_entries
   WHERE account_id = (SELECT id FROM ledger_accounts
                        WHERE tenant_id = NEW.tenant_id AND asset_id = NEW.asset_id
                          AND kind = 'world')
     AND ledger_seq IS NOT NULL
   ORDER BY ledger_seq DESC LIMIT 1;
  NEW.requested_ledger := GREATEST(reached, moved);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION books_proven(tenant UUID, asset UUID, since BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM books_proofs p
      JOIN event_audits e ON e.tenant_id = p.tenant_id AND e.asset_id = p.asset_id
     WHERE p.tenant_id = tenant AND p.asset_id = asset
       AND p.ledger_seq >= since AND p.ledger_seq > p.refuted_ledger
       AND e.ledger_seq >= since
  )
$$;

CREATE OR REPLACE FUNCTION withdrawal_hold() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  signed BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'withdrawals start pending' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.amount, NEW.fee, NEW.account_id, NEW.destination,
      NEW.destination_base, NEW.asset_id, NEW.customer_id, NEW.idem_key)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.amount, OLD.fee, OLD.account_id, OLD.destination,
      OLD.destination_base, OLD.asset_id, OLD.customer_id, OLD.idem_key) THEN
    RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF OLD.status NOT IN ('pending','submitted') THEN
    RAISE EXCEPTION 'withdrawal % is already %', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Whoever reads the chain says what happened. What did not happen is for others to say.
  IF session_user = 'muxledger_ingestor' AND NEW.status <> 'confirmed' THEN
    RAISE EXCEPTION 'withdrawal % cannot be made % from here', NEW.id, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  signed := EXISTS (SELECT 1 FROM withdrawal_attempts
                     WHERE withdrawal_id = NEW.id AND state = 'live');
  IF NEW.status = 'submitted' AND NOT signed THEN
    RAISE EXCEPTION 'withdrawal % has no signature out', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Money that a signature can still move is not promised to anyone else.
  IF (NEW.status = 'pending' AND signed)
     OR (NEW.status = 'failed' AND (signed OR OLD.status <> 'pending')) THEN
    RAISE EXCEPTION 'withdrawal % has a signature out', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Only the chain says that it was paid.
  IF NEW.status = 'confirmed' AND NOT EXISTS (
       SELECT 1 FROM chain_events
        WHERE withdrawal_id = NEW.id AND tenant_id = NEW.tenant_id AND direction = 'out'
          AND status = 'settled' AND asset_id = NEW.asset_id AND amount = NEW.amount
          AND ledger_seq = NEW.settled_ledger AND tx_hash = NEW.tx_hash) THEN
    RAISE EXCEPTION 'withdrawal % was not seen on the chain', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- A signature is over when the payout was seen, or when it has expired unused.
CREATE OR REPLACE FUNCTION withdrawal_attempt_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
     (NEW.id, NEW.tenant_id, NEW.withdrawal_id, NEW.nonce, NEW.signed_ledger,
      NEW.expiration_ledger, NEW.func_xdr, NEW.auth_xdr)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.withdrawal_id, OLD.nonce, OLD.signed_ledger,
      OLD.expiration_ledger, OLD.func_xdr, OLD.auth_xdr) THEN
    RAISE EXCEPTION 'a signature cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state <> OLD.state AND OLD.state <> 'live' THEN
    RAISE EXCEPTION 'attempt % is already %', OLD.id, OLD.state
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' AND (NEW.state = 'dead'
       OR (NEW.state = 'live' AND session_user = 'muxledger_ingestor')) THEN
    RAISE EXCEPTION 'attempt % cannot start %', NEW.id, NEW.state
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.state = 'landed' AND (TG_OP = 'INSERT' OR OLD.state <> 'landed') AND NOT EXISTS (
       SELECT 1 FROM withdrawals WHERE id = NEW.withdrawal_id AND status = 'confirmed') THEN
    RAISE EXCEPTION 'withdrawal % was not seen on the chain', NEW.withdrawal_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER withdrawal_attempt_guard ON withdrawal_attempts;
CREATE TRIGGER withdrawal_attempt_guard BEFORE INSERT OR UPDATE ON withdrawal_attempts
  FOR EACH ROW EXECUTE FUNCTION withdrawal_attempt_guard();

-- ---------------------------------------------------------------- the breaker

-- Whoever can stop payouts cannot thereby start them again.
CREATE FUNCTION pause_withdrawals(tenant UUID, why TEXT, who TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE tenants SET withdrawals_paused_at = now(), withdrawals_paused_reason = why
   WHERE id = tenant AND withdrawals_paused_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, who, 'withdrawals.paused', jsonb_build_object('reason', why));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION pause_withdrawals(UUID, TEXT, TEXT) FROM PUBLIC;

-- Money that left unexplained stops payouts, whoever books it.
CREATE FUNCTION unexpected_outflow() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  asset assets;
BEGIN
  IF (SELECT pause_on_alert FROM tenants WHERE id = NEW.tenant_id) THEN
    SELECT * INTO asset FROM assets WHERE id = NEW.asset_id;
    PERFORM pause_withdrawals(NEW.tenant_id, format('unexpected %s of %s %s in %s',
      NEW.event_type, NEW.amount, asset.code, NEW.tx_hash), 'system');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER unexpected_outflow AFTER INSERT ON chain_events
  FOR EACH ROW WHEN (NEW.status = 'unexpected') EXECUTE FUNCTION unexpected_outflow();

-- Nobody but somebody at the command line starts them again while the books are wrong.
CREATE FUNCTION tenant_resume_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.withdrawals_paused_at IS NOT NULL AND NEW.withdrawals_paused_at IS NULL
     AND session_user = 'muxledger_api' AND EXISTS (
       SELECT 1 FROM assets a CROSS JOIN LATERAL (
         SELECT status FROM reconciliations r
          WHERE r.tenant_id = a.tenant_id AND r.asset_id = a.id ORDER BY r.id DESC LIMIT 1) last
        WHERE a.tenant_id = NEW.id AND last.status = 'mismatch') THEN
    RAISE EXCEPTION 'the books do not match the chain' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_resume_guard BEFORE UPDATE OF withdrawals_paused_at ON tenants
  FOR EACH ROW EXECUTE FUNCTION tenant_resume_guard();

-- ---------------------------------------------------------------- webhooks

-- Each service reports what is its business.
CREATE FUNCTION outbox_sender() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT (CASE session_user
       WHEN 'muxledger_api' THEN NEW.event_type = 'deposit.credited'
       WHEN 'muxledger_ingestor' THEN NEW.event_type IN
         ('deposit.credited','deposit.suspense','withdrawal.confirmed','outflow.unexpected')
       WHEN 'muxledger_withdrawals' THEN NEW.event_type IN
         ('withdrawal.failed','outflow.unexpected')
       WHEN 'muxledger_reconciler' THEN NEW.event_type = 'reconciliation.mismatch'
       ELSE true
     END) THEN
    RAISE EXCEPTION '% cannot be reported from here', NEW.event_type
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_sender BEFORE INSERT ON outbox
  FOR EACH ROW EXECUTE FUNCTION outbox_sender();
CREATE TRIGGER outbox_identity BEFORE UPDATE ON outbox
  FOR EACH ROW EXECUTE FUNCTION identity_guard('attempts', 'next_try_at', 'first_try_at',
    'lease_until', 'delivered_at', 'failed_at', 'last_status', 'last_error');

-- ---------------------------------------------------------------- functions

-- What triggers do, they do with the rights of whoever owns the tables. Whoever may make a
-- table could attach them to it. (Triggers that exist need no rights to run.)
DO $$
DECLARE
  f REGPROCEDURE;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
              AND p.prorettype = 'trigger'::regtype
              AND NOT EXISTS (SELECT 1 FROM pg_depend d
                               WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                                 AND d.deptype = 'e') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION last_settled_entry() FROM PUBLIC;
