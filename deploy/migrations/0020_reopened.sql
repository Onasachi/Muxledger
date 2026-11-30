-- A payout whose confirmation was undone is open again.
--
-- It used to stay confirmed, and its amount went to suspense, for somebody to give back. There
-- it made up for what was missing, so that nobody noticed that something was. And whoever gave
-- it back could not know whether a signature that was forgotten could still make it. Open
-- again, it is what any open payout is: the money is the customer's, and held, until the chain
-- has the last word.

-- ---------------------------------------------------------------- events

DROP INDEX chain_events_withdrawal;
CREATE INDEX chain_events_withdrawal ON chain_events (withdrawal_id) WHERE withdrawal_id IS NOT NULL;
-- One at a time. What was undone does not stand in the way.
CREATE UNIQUE INDEX chain_events_settled ON chain_events (withdrawal_id) WHERE status = 'settled';

-- The name of an event says where it is, in every part. (Comparing goes by it.)
CREATE OR REPLACE FUNCTION chain_event_booked() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  asset assets;
  customer customers;
  payout withdrawals;
  compared BIGINT;
  place BIGINT;
BEGIN
  SELECT * INTO asset FROM assets WHERE id = NEW.asset_id;
  IF NOT FOUND OR asset.tenant_id <> NEW.tenant_id OR asset.contract_c <> NEW.token_c THEN
    RAISE EXCEPTION 'event % is not of that asset', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.event_id !~ '^[0-9]{19}-[0-9]{10}$' THEN
    RAISE EXCEPTION 'event % is not of ledger %', NEW.event_id, NEW.ledger_seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  place := split_part(NEW.event_id, '-', 1)::bigint;
  IF (place >> 32, place & 4095, split_part(NEW.event_id, '-', 2)::bigint)
       IS DISTINCT FROM (NEW.ledger_seq, NEW.op_index::bigint, NEW.event_index::bigint) THEN
    RAISE EXCEPTION 'event % is not of ledger %', NEW.event_id, NEW.ledger_seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Part of the opening balance. (Nothing else from that time is booked.)
  IF NEW.status = 'ignored' AND NEW.ledger_seq <= asset.opening_ledger
     AND (NEW.customer_id, NEW.withdrawal_id, NEW.resolved_at) IS NOT DISTINCT FROM (NULL, NULL, NULL) THEN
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

  SELECT * INTO customer FROM customers WHERE id = NEW.customer_id;
  SELECT * INTO payout FROM withdrawals WHERE id = NEW.withdrawal_id;
  IF NEW.resolved_at IS NOT NULL OR (NEW.status = 'ignored') <> (NEW.amount <= 0)
     -- What it spent says whose it was, and is compared as well.
     OR (NEW.direction = 'out') <> (NEW.spent_nonces IS NOT NULL)
     OR NOT COALESCE(CASE NEW.status
       WHEN 'credited' THEN NEW.direction = 'in' AND NEW.withdrawal_id IS NULL
         AND customer.tenant_id = NEW.tenant_id AND customer.muxed_id = NEW.to_muxed_id
       WHEN 'suspense' THEN NEW.direction = 'in' AND NEW.customer_id IS NULL
                            AND NEW.withdrawal_id IS NULL
       WHEN 'unexpected' THEN NEW.direction = 'out' AND NEW.customer_id IS NULL
                              AND NEW.withdrawal_id IS NULL
       WHEN 'ignored' THEN NEW.customer_id IS NULL AND NEW.withdrawal_id IS NULL
       WHEN 'settled' THEN NEW.direction = 'out'
         AND payout.status IN ('pending','submitted')
         AND payout.tenant_id = NEW.tenant_id AND payout.asset_id = NEW.asset_id
         AND payout.amount = NEW.amount AND payout.customer_id = NEW.customer_id
         AND payout.nonce = ANY (NEW.spent_nonces)
         AND payout.destination_base =
             CASE NEW.event_type WHEN 'burn' THEN asset.issuer ELSE NEW.to_addr END
     END, false) THEN
    RAISE EXCEPTION 'event % cannot be %', NEW.event_id, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- (What is undone may come from a customer, from suspense, and from fees.)
CREATE OR REPLACE FUNCTION chain_event_whole() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  what TEXT := CASE WHEN NEW.status = 'void' THEN 'void'
                    WHEN TG_OP = 'UPDATE' THEN 'assignment'
                    WHEN NEW.direction = 'in' THEN 'deposit'
                    ELSE 'outflow' END;
  payout withdrawals;
  n INT;
BEGIN
  IF NEW.status = 'settled' THEN
    SELECT * INTO payout FROM withdrawals WHERE id = NEW.withdrawal_id;
    IF (payout.status, payout.settled_ledger, payout.tx_hash)
         IS DISTINCT FROM ('confirmed', NEW.ledger_seq, NEW.tx_hash) THEN
      RAISE EXCEPTION 'event % has not settled its payout', NEW.event_id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NULL;
  END IF;
  -- (Or it was made elsewhere.)
  IF NEW.status = 'void' AND NEW.withdrawal_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM withdrawals WHERE id = NEW.withdrawal_id AND status = 'confirmed')
     AND NOT EXISTS (SELECT 1 FROM (SELECT status FROM chain_events
                                     WHERE withdrawal_id = NEW.withdrawal_id OFFSET 0) c
                      WHERE c.status = 'settled') THEN
    RAISE EXCEPTION 'the payout of event % is not open again', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT count(*) INTO n
    FROM (SELECT reason FROM ledger_entries
           WHERE ref_type = 'chain_event' AND ref_id = NEW.id::text OFFSET 0) e
   WHERE e.reason = what;
  IF NOT (n = 2 OR (what = 'void' AND n IN (3, 4))) THEN
    RAISE EXCEPTION 'the % of event % was not entered', what, NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------- payouts

-- How often a payout was said to have been made, and was not.
CREATE FUNCTION times_undone(withdrawal UUID) RETURNS INT LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT count(*)::int FROM (SELECT status FROM chain_events
                              WHERE withdrawal_id = withdrawal OFFSET 0) c
   WHERE c.status = 'void'
$$;

CREATE OR REPLACE FUNCTION withdrawal_whole() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  n INT;
BEGIN
  SELECT count(*) INTO n
    FROM (SELECT reason FROM ledger_entries
           WHERE ref_type = 'withdrawal' AND ref_id = NEW.id::text OFFSET 0) e
   WHERE e.reason IN ('withdrawal','fee');
  IF n <> (CASE WHEN NEW.fee > 0 THEN 4 ELSE 2 END) * (1 + times_undone(NEW.id)) THEN
    RAISE EXCEPTION 'withdrawal % was not entered', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION withdrawal_hold() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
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
      OLD.destination_base, OLD.asset_id, OLD.customer_id, OLD.idem_key)
     -- When it was made is said once, when it is.
     OR (NEW.status = OLD.status
         AND (NEW.settled_ledger, NEW.tx_hash) IS DISTINCT FROM (OLD.settled_ledger, OLD.tx_hash)) THEN
    RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Whoever reads the chain says what happened. What did not happen is for others to say.
  IF session_user = 'muxledger_ingestor'
     AND (NEW.status <> 'confirmed' OR OLD.status = 'confirmed' OR NEW.lease_until IS NOT NULL) THEN
    RAISE EXCEPTION 'withdrawal % cannot be made % from here', NEW.id, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'failed' OR (OLD.status = 'confirmed' AND (
       -- That it was made was not so, as somebody at the command line has found out.
       NEW.status NOT IN ('pending','submitted') OR NEW.settled_ledger IS NOT NULL
       OR NEW.tx_hash IS NOT NULL
       OR session_user IN ('muxledger_api','muxledger_ingestor','muxledger_withdrawals',
                           'muxledger_reconciler','muxledger_webhooks')
       OR EXISTS (SELECT 1 FROM (SELECT status FROM chain_events
                                  WHERE withdrawal_id = NEW.id OFFSET 0) c
                   WHERE c.status = 'settled'))) THEN
    RAISE EXCEPTION 'withdrawal % is already %', OLD.id, OLD.status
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
       SELECT 1 FROM (SELECT * FROM chain_events WHERE withdrawal_id = NEW.id OFFSET 0) c
        WHERE c.tenant_id = NEW.tenant_id AND c.direction = 'out'
          AND c.status = 'settled' AND c.asset_id = NEW.asset_id AND c.amount = NEW.amount
          AND c.ledger_seq = NEW.settled_ledger AND c.tx_hash = NEW.tx_hash) THEN
    RAISE EXCEPTION 'withdrawal % was not seen on the chain', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- A signature is over when the payout was seen, or when it has expired unused. If it was not
-- seen after all, it is not over.
CREATE OR REPLACE FUNCTION withdrawal_attempt_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  payout RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND
     (NEW.id, NEW.tenant_id, NEW.withdrawal_id, NEW.nonce, NEW.signed_ledger,
      NEW.expiration_ledger, NEW.func_xdr, NEW.auth_xdr)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.withdrawal_id, OLD.nonce, OLD.signed_ledger,
      OLD.expiration_ledger, OLD.func_xdr, OLD.auth_xdr) THEN
    RAISE EXCEPTION 'a signature cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state <> OLD.state AND OLD.state <> 'live'
     AND NOT (OLD.state = 'landed' AND NEW.state = CASE NEW.func_xdr WHEN '' THEN 'dead' ELSE 'live' END
              AND session_user NOT IN ('muxledger_api','muxledger_ingestor','muxledger_withdrawals',
                                       'muxledger_reconciler','muxledger_webhooks')
              AND NOT EXISTS (SELECT 1 FROM (SELECT status FROM chain_events
                                              WHERE withdrawal_id = NEW.withdrawal_id OFFSET 0) c
                               WHERE c.status = 'settled')) THEN
    RAISE EXCEPTION 'attempt % is already %', OLD.id, OLD.state
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' AND (NEW.state = 'dead'
       OR (NEW.state = 'live' AND session_user = 'muxledger_ingestor')) THEN
    RAISE EXCEPTION 'attempt % cannot start %', NEW.id, NEW.state
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  SELECT status, settled_ledger, withdrawals.tx_hash INTO payout
    FROM withdrawals WHERE id = NEW.withdrawal_id;
  IF NEW.state = 'landed' AND (TG_OP = 'INSERT' OR OLD.state <> 'landed')
     AND payout.status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'withdrawal % was not seen on the chain', NEW.withdrawal_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Whoever reads the chain knows that it was signed, and no more than that.
  IF session_user = 'muxledger_ingestor' AND (NEW.state <> 'landed'
       OR NEW.tx_hash IS DISTINCT FROM payout.tx_hash
       OR (TG_OP = 'UPDATE' AND OLD.state <> 'live')
       OR (TG_OP = 'INSERT' AND (NEW.func_xdr, NEW.auth_xdr, NEW.signed_ledger, NEW.expiration_ledger)
             IS DISTINCT FROM ('', '', payout.settled_ledger, payout.settled_ledger))) THEN
    RAISE EXCEPTION 'attempt % cannot be that from here', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- What is asked for is that it waits no longer than it has to. For how long that is, is not.
CREATE OR REPLACE FUNCTION withdrawal_requested_ledger() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  reached BIGINT;
  latest BIGINT;
  opened BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.nonce <> OLD.nonce
       OR NEW.requested_ledger NOT IN (0, OLD.requested_ledger)) THEN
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
  NEW.requested_ledger :=
    LEAST(OLD.requested_ledger, GREATEST(latest, opened, last_movement(NEW.asset_id)));
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- entries

-- What was undone and paid back before there were repayments, was paid back.
CREATE OR REPLACE FUNCTION owed(account UUID) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT GREATEST(0, (
    SELECT COALESCE(sum(short_of(c.id)), 0)
      FROM ledger_accounts a
      JOIN chain_events c ON c.customer_id = a.customer_id AND c.asset_id = a.asset_id
                         AND c.status = 'void' AND c.direction = 'in'
     WHERE a.id = account) - (
    SELECT COALESCE(sum(e.amount), 0)
      FROM withdrawals w
      JOIN ledger_entries e ON e.ref_type = 'withdrawal' AND e.ref_id = w.id::text
                           AND e.reason = 'void' AND e.amount > 0
     WHERE w.account_id = account AND w.unfunded > 0))
$$;
CREATE INDEX withdrawals_unfunded ON withdrawals (account_id) WHERE unfunded > 0;

CREATE OR REPLACE FUNCTION entry_follows(e ledger_entries, account ledger_accounts) RETURNS BOOLEAN
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  c chain_events;
  w withdrawals;
  t transfers;
  before INT;
BEGIN
  IF (session_user = 'muxledger_ingestor'
        AND e.reason NOT IN ('deposit','outflow','withdrawal','fee','repayment'))
     OR (session_user = 'muxledger_api' AND e.reason NOT IN ('transfer','assignment','repayment')) THEN
    RETURN false;
  END IF;
  -- Corrections, made by somebody at the command line, and audited.
  IF e.reason IN ('opening','adjust','void') THEN
    RETURN true;
  END IF;

  IF e.reason = 'repayment' THEN
    IF e.ref_type IS DISTINCT FROM 'chain_event' OR e.ref_id !~ '^[1-9][0-9]{0,17}$' THEN
      RETURN false;
    END IF;
    SELECT * INTO c FROM chain_events WHERE id = e.ref_id::bigint;
    RETURN COALESCE(c.tenant_id = e.tenant_id AND c.asset_id = account.asset_id
      AND c.direction = 'in' AND c.status = 'void' AND c.customer_id IS NOT NULL
      -- Services see to it when it is credited again, and at no other time.
      AND (session_user NOT IN ('muxledger_ingestor','muxledger_api') OR EXISTS (
            SELECT 1 FROM chain_events x
             WHERE x.tenant_id = c.tenant_id AND x.event_id = c.event_id AND x.direction = 'in'
               AND x.status = 'credited' AND x.customer_id = c.customer_id))
      AND CASE account.kind
            WHEN 'customer' THEN e.amount < 0 AND account.customer_id = c.customer_id
            WHEN 'suspense' THEN e.amount > 0 AND e.amount <= short_of(c.id) END, false);
  END IF;

  -- Once. (The account is locked, so nobody else is adding the same at this moment.) A payout
  -- once more for every time that it turned out not to have been made.
  SELECT count(*) INTO before
    FROM (SELECT x.account_id, x.reason FROM ledger_entries x
           WHERE x.ref_type = e.ref_type AND x.ref_id = e.ref_id OFFSET 0) same
   WHERE same.account_id = e.account_id AND same.reason = e.reason;
  IF e.reason NOT IN ('withdrawal','fee') AND before > 0 THEN
    RETURN false;
  END IF;

  IF e.reason IN ('deposit','outflow','assignment') THEN
    IF e.ref_type IS DISTINCT FROM 'chain_event' OR e.ref_id !~ '^[1-9][0-9]{0,17}$' THEN
      RETURN false;
    END IF;
    SELECT * INTO c FROM chain_events WHERE id = e.ref_id::bigint;
    RETURN COALESCE(c.tenant_id = e.tenant_id AND c.asset_id = account.asset_id AND CASE e.reason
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
    SELECT * INTO w FROM withdrawals WHERE id = e.ref_id::uuid;
    RETURN COALESCE(w.tenant_id = e.tenant_id AND w.asset_id = account.asset_id
                    AND w.status = 'confirmed'
                    AND before = (CASE before WHEN 0 THEN 0 ELSE times_undone(w.id) END)
                    AND CASE e.reason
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
    SELECT * INTO t FROM transfers WHERE id = e.txn_id;
    RETURN COALESCE(t.tenant_id = e.tenant_id AND t.asset_id = account.asset_id AND (
      (e.amount = t.amount AND account.customer_id = t.to_customer_id)
      OR (e.amount = -t.amount AND CASE WHEN t.from_customer_id IS NULL THEN account.kind = 'fees'
                                        ELSE account.customer_id = t.from_customer_id END)), false);
  END IF;
  RETURN false;
END $$;

-- ---------------------------------------------------------------- what services may say

-- Reading goes forward, and where it is says how far it is.
CREATE OR REPLACE FUNCTION ingest_cursor_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.tenant_id, NEW.stream) IS DISTINCT FROM (OLD.tenant_id, OLD.stream) THEN
    RAISE EXCEPTION 'cursors cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF session_user <> 'muxledger_ingestor' THEN
    RETURN NEW;
  END IF;
  NEW.behind_ledger := GREATEST(OLD.behind_ledger, NEW.behind_ledger);
  IF (NEW.cursor, NEW.ledger_seq) IS DISTINCT FROM (OLD.cursor, OLD.ledger_seq)
     AND (NEW.cursor !~ '^[0-9]{19}-[0-9]{10}$' OR NEW.ledger_seq < OLD.ledger_seq
          OR NEW.cursor COLLATE "C" < OLD.cursor COLLATE "C"
          OR (split_part(NEW.cursor, '-', 1)::bigint >> 32) - NEW.ledger_seq NOT IN (0, 1)) THEN
    RAISE EXCEPTION 'reading cannot go to % from here', NEW.cursor
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- For adjustments that are asked for again.
CREATE INDEX audit_log_adjusted ON audit_log (target) WHERE action = 'ledger.adjusted';

-- Others say what they have done. Nobody else's.
CREATE FUNCTION audit_log_sender() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_api' AND NEW.action NOT IN
       ('withdrawals.paused','withdrawals.resumed','suspense.assigned','customer.active',
        'customer.disabled') THEN
    RAISE EXCEPTION '% is not done from here', NEW.action
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_log_sender BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_sender();
REVOKE ALL ON FUNCTION audit_log_sender() FROM PUBLIC;

-- Whole reasons are compared, and of many, the last are shown.
CREATE OR REPLACE FUNCTION pause_withdrawals(tenant UUID, why TEXT, who TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET enable_seqscan = off SET plan_cache_mode = force_custom_plan AS $$
BEGIN
  IF session_user IN ('muxledger_ingestor','muxledger_withdrawals','muxledger_reconciler') THEN
    who := 'system';
  END IF;
  why := replace(why, '; ', ', ');
  UPDATE tenants
     SET withdrawals_paused_at = clock_timestamp(),
         withdrawals_paused_reason = CASE
           WHEN withdrawals_paused_at IS NULL THEN why
           ELSE right(withdrawals_paused_reason || '; ' || why, 1000) END
   WHERE id = tenant
     AND (withdrawals_paused_at IS NULL
          OR why <> ALL (string_to_array(withdrawals_paused_reason, '; ')));
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, who, 'withdrawals.paused', jsonb_build_object('reason', why));
  RETURN true;
END $$;
