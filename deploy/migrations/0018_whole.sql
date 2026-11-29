-- What is booked is booked whole.
--
-- That every entry follows from something that happened did not mean that everything was
-- entered that follows. Whoever writes entries could leave out the other halves of two things
-- that add up to nothing: a payout that is not debited and a deposit that is not credited, or
-- a payout that is over without having cost anything. The total is right all the same. So a
-- transaction is about one thing, and what happened has all of its entries when it is
-- committed, or it is not committed.

-- ---------------------------------------------------------------- transactions

CREATE OR REPLACE FUNCTION ledger_txn_balanced() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  off RECORD;
BEGIN
  SELECT a.asset_id, sum(e.amount) AS total INTO off
    FROM ledger_entries e
    JOIN ledger_accounts a ON a.id = e.account_id
   WHERE e.txn_id = NEW.txn_id
   GROUP BY a.asset_id
  HAVING sum(e.amount) <> 0
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'unbalanced ledger transaction %: asset % is off by %',
      NEW.txn_id, off.asset_id, off.total USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM ledger_entries e
              WHERE e.txn_id = NEW.txn_id
                AND (e.reason, e.ref_type, e.ref_id)
                    IS DISTINCT FROM (NEW.reason, NEW.ref_type, NEW.ref_id)) THEN
    RAISE EXCEPTION 'ledger transaction % is about more than one thing', NEW.txn_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;

-- An event has its entries, and one that settles a payout has settled it.
CREATE FUNCTION chain_event_whole() RETURNS trigger LANGUAGE plpgsql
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
  SELECT count(*) INTO n
    FROM (SELECT reason FROM ledger_entries
           WHERE ref_type = 'chain_event' AND ref_id = NEW.id::text OFFSET 0) e
   WHERE e.reason = what;
  -- (What is undone may come from a customer and from suspense.)
  IF NOT (n = 2 OR (n = 3 AND what = 'void')) THEN
    RAISE EXCEPTION 'the % of event % was not entered', what, NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER chain_event_whole AFTER INSERT ON chain_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status <> 'ignored') EXECUTE FUNCTION chain_event_whole();
CREATE CONSTRAINT TRIGGER chain_event_change_whole AFTER UPDATE ON chain_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status <> OLD.status AND OLD.status <> 'ignored')
  EXECUTE FUNCTION chain_event_whole();

CREATE FUNCTION withdrawal_whole() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  n INT;
BEGIN
  SELECT count(*) INTO n
    FROM (SELECT reason FROM ledger_entries
           WHERE ref_type = 'withdrawal' AND ref_id = NEW.id::text OFFSET 0) e
   WHERE e.reason IN ('withdrawal','fee');
  IF n <> (CASE WHEN NEW.fee > 0 THEN 4 ELSE 2 END) THEN
    RAISE EXCEPTION 'withdrawal % was not entered', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER withdrawal_whole AFTER UPDATE ON withdrawals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status = 'confirmed' AND OLD.status <> 'confirmed')
  EXECUTE FUNCTION withdrawal_whole();

CREATE FUNCTION transfer_whole() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  IF (SELECT count(*) FROM ledger_entries WHERE txn_id = NEW.id) <> 2 THEN
    RAISE EXCEPTION 'transfer % was not entered', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER transfer_whole AFTER INSERT ON transfers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION transfer_whole();

-- ---------------------------------------------------------------- events

-- One event per payout, also if it turned out not to have happened.
DROP INDEX chain_events_withdrawal;
CREATE UNIQUE INDEX chain_events_withdrawal
  ON chain_events (withdrawal_id) WHERE withdrawal_id IS NOT NULL;

CREATE OR REPLACE FUNCTION chain_event_booked() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  asset assets;
  customer customers;
  payout withdrawals;
  compared BIGINT;
BEGIN
  SELECT * INTO asset FROM assets WHERE id = NEW.asset_id;
  IF NOT FOUND OR asset.tenant_id <> NEW.tenant_id OR asset.contract_c <> NEW.token_c THEN
    RAISE EXCEPTION 'event % is not of that asset', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- The ID says which ledger it is from.
  IF NEW.event_id !~ '^\d{19}-\d{10}$'
     OR (split_part(NEW.event_id, '-', 1)::bigint >> 32) <> NEW.ledger_seq THEN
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

CREATE OR REPLACE FUNCTION chain_event_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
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
  IF (NEW.status, NEW.customer_id, NEW.resolved_at)
       IS DISTINCT FROM (OLD.status, OLD.customer_id, OLD.resolved_at)
     AND NOT (OLD.status = 'suspense' AND NEW.status = 'credited' AND NEW.customer_id IS NOT NULL
              AND OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL)
     AND NOT (OLD.status <> 'void' AND NEW.status = 'void'
              AND (NEW.customer_id, NEW.resolved_at)
                  IS NOT DISTINCT FROM (OLD.customer_id, OLD.resolved_at)
              -- That takes somebody at the command line, who asks the chain.
              AND session_user <> 'muxledger_api')
  THEN
    RAISE EXCEPTION 'chain event % is %, and stays so', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.void_lifted <> OLD.void_lifted AND NOT (OLD.status = 'void' AND NEW.void_lifted) THEN
    RAISE EXCEPTION 'chain event % cannot be reinstated', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- numbers

-- Whoever may add rows does not choose their numbers: one that is taken ahead of its time
-- stands in the way of whoever gets it.
CREATE FUNCTION numbered() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.id := nextval(TG_ARGV[0]::regclass);
  RETURN NEW;
END $$;
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['chain_events','outbox','audit_log','reconciliations'] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN id DROP DEFAULT', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I
                    FOR EACH ROW EXECUTE FUNCTION numbered(%L)',
                   t || '_numbered', t, 'public.' || t || '_id_seq');
  END LOOP;
END $$;

-- ---------------------------------------------------------------- entries

-- What a customer had spent of a deposit that was undone is paid back when they can, and
-- at the latest when it is booked again.
ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_reason_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_reason_check CHECK (reason IN
  ('deposit','withdrawal','transfer','fee','assignment','outflow','opening','adjust','void',
   'repayment'));
CREATE INDEX chain_events_undone ON chain_events (customer_id)
  WHERE status = 'void' AND customer_id IS NOT NULL;

-- What suspense is short of because of an event that was undone.
CREATE FUNCTION short_of(event BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT GREATEST(0, COALESCE(-sum(e.amount), 0))
    FROM (SELECT account_id, amount, reason FROM ledger_entries
           WHERE ref_type = 'chain_event' AND ref_id = event::text OFFSET 0) e
    JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'suspense'
   WHERE e.reason IN ('void','repayment')
$$;

-- What the owner of an account still owes.
CREATE FUNCTION owed(account UUID) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT COALESCE(sum(short_of(c.id)), 0)
    FROM ledger_accounts a
    JOIN chain_events c ON c.customer_id = a.customer_id AND c.asset_id = a.asset_id
                       AND c.status = 'void' AND c.direction = 'in'
   WHERE a.id = account
$$;
REVOKE ALL ON FUNCTION short_of(BIGINT), owed(UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION entry_follows(e ledger_entries, account ledger_accounts) RETURNS BOOLEAN
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  c chain_events;
  w withdrawals;
  t transfers;
BEGIN
  IF (session_user = 'muxledger_ingestor'
        AND e.reason NOT IN ('deposit','outflow','withdrawal','fee','repayment'))
     OR (session_user = 'muxledger_api' AND e.reason NOT IN ('transfer','assignment')) THEN
    RETURN false;
  END IF;
  -- Corrections, made by somebody at the command line, and audited.
  IF e.reason IN ('opening','adjust','void') THEN
    RETURN true;
  END IF;

  IF e.reason = 'repayment' THEN
    IF e.ref_type IS DISTINCT FROM 'chain_event' OR e.ref_id !~ '^[1-9]\d{0,17}$' THEN
      RETURN false;
    END IF;
    SELECT * INTO c FROM chain_events WHERE id = e.ref_id::bigint;
    RETURN COALESCE(c.tenant_id = e.tenant_id AND c.asset_id = account.asset_id
      AND c.direction = 'in' AND c.status = 'void' AND c.customer_id IS NOT NULL
      AND (session_user <> 'muxledger_ingestor' OR EXISTS (
            SELECT 1 FROM chain_events x
             WHERE x.tenant_id = c.tenant_id AND x.event_id = c.event_id AND x.direction = 'in'
               AND x.status = 'credited' AND x.customer_id = c.customer_id))
      AND CASE account.kind
            WHEN 'customer' THEN e.amount < 0 AND account.customer_id = c.customer_id
            WHEN 'suspense' THEN e.amount > 0 AND e.amount <= short_of(c.id) END, false);
  END IF;

  -- Once. (The account is locked, so nobody else is adding the same at this moment.)
  IF EXISTS (SELECT 1 FROM (SELECT x.account_id, x.reason FROM ledger_entries x
                             WHERE x.ref_type = e.ref_type AND x.ref_id = e.ref_id OFFSET 0) same
              WHERE same.account_id = e.account_id AND same.reason = e.reason) THEN
    RETURN false;
  END IF;

  IF e.reason IN ('deposit','outflow','assignment') THEN
    IF e.ref_type IS DISTINCT FROM 'chain_event' OR e.ref_id !~ '^[1-9]\d{0,17}$' THEN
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
                    AND w.status = 'confirmed' AND CASE e.reason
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

CREATE OR REPLACE FUNCTION ledger_account_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.balance <> 0 OR NEW.held <> 0 OR NEW.head <> '\x' THEN
      RAISE EXCEPTION 'ledger accounts start empty' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.balance <> OLD.balance OR NEW.held <> OLD.held OR NEW.head <> OLD.head)
       AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'balances and holds cannot be set directly'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.asset_id, NEW.kind, NEW.customer_id)
       IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.asset_id, OLD.kind, OLD.customer_id) THEN
    RAISE EXCEPTION 'ledger accounts cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Nobody can give away fees that were not kept. (What is below zero may come up again.)
  IF NEW.kind = 'fees' AND NEW.balance < 0 AND NEW.balance < OLD.balance THEN
    RAISE EXCEPTION 'there are not that many fees' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- amounts

-- An issuer can mint to the pool, and claw back, as often as they like. What that leaves on
-- two accounts must not become too large for a column: nobody's deposits would be booked.
ALTER TABLE ledger_accounts
  ALTER COLUMN balance TYPE NUMERIC(60,0),
  ALTER COLUMN held TYPE NUMERIC(60,0);
ALTER TABLE ledger_entries ALTER COLUMN balance_after TYPE NUMERIC(60,0);
ALTER TABLE reconciliations DROP COLUMN difference;
ALTER TABLE reconciliations
  ALTER COLUMN on_chain TYPE NUMERIC(60,0),
  ALTER COLUMN ledger_total TYPE NUMERIC(60,0);
ALTER TABLE reconciliations
  ADD COLUMN difference NUMERIC(61,0) GENERATED ALWAYS AS (on_chain - ledger_total) STORED;

CREATE OR REPLACE FUNCTION ledger_entry_applied() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  now_at NUMERIC;
BEGIN
  UPDATE ledger_accounts SET balance = balance + NEW.amount, head = NEW.hash
   WHERE id = NEW.account_id RETURNING balance INTO now_at;
  IF now_at IS DISTINCT FROM NEW.balance_after THEN
    RAISE EXCEPTION 'entries of one account are inserted one at a time'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION chain_event_whole(), withdrawal_whole(), transfer_whole(), numbered()
  FROM PUBLIC;
