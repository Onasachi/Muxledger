-- What triggers look up, they look up by key, however small a table was when they did it first.
--
-- Plans are kept, and for a table with ten rows any plan is as good as another: one that reads
-- all of them, or all of a tenant. It is made again when Postgres analyzes the table, and until
-- then every entry costs more than the one before. So each lookup is by one key, for which there
-- is one index, and what else has to be true is checked afterwards.

CREATE OR REPLACE FUNCTION entry_follows(e ledger_entries, account ledger_accounts) RETURNS BOOLEAN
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
  IF EXISTS (SELECT 1 FROM (SELECT x.account_id, x.reason FROM ledger_entries x
                             WHERE x.ref_type = e.ref_type AND x.ref_id = e.ref_id OFFSET 0) same
              WHERE same.account_id = e.account_id AND same.reason = e.reason) THEN
    RETURN false;
  END IF;

  IF e.reason IN ('deposit','outflow','assignment') THEN
    IF e.ref_type IS DISTINCT FROM 'chain_event' OR e.ref_id !~ '^\d{1,18}$' THEN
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

CREATE OR REPLACE FUNCTION ledger_entry_apply() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  account ledger_accounts;
BEGIN
  SELECT * INTO account FROM ledger_accounts WHERE id = NEW.account_id FOR NO KEY UPDATE;
  IF NOT FOUND OR account.tenant_id <> NEW.tenant_id THEN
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

CREATE OR REPLACE FUNCTION chain_event_booked() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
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

  SELECT * INTO customer FROM customers WHERE id = NEW.customer_id;
  SELECT * INTO payout FROM withdrawals WHERE id = NEW.withdrawal_id;
  IF NEW.resolved_at IS NOT NULL OR NOT COALESCE(CASE NEW.status
       WHEN 'credited' THEN NEW.direction = 'in' AND NEW.withdrawal_id IS NULL
         AND customer.tenant_id = NEW.tenant_id AND customer.muxed_id = NEW.to_muxed_id
       WHEN 'suspense' THEN NEW.direction = 'in' AND NEW.customer_id IS NULL
                            AND NEW.withdrawal_id IS NULL
       WHEN 'unexpected' THEN NEW.direction = 'out' AND NEW.customer_id IS NULL
                              AND NEW.withdrawal_id IS NULL
       WHEN 'settled' THEN NEW.direction = 'out'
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
       SELECT 1 FROM (SELECT * FROM chain_events WHERE withdrawal_id = NEW.id OFFSET 0) c
        WHERE c.tenant_id = NEW.tenant_id AND c.direction = 'out'
          AND c.status = 'settled' AND c.asset_id = NEW.asset_id AND c.amount = NEW.amount
          AND c.ledger_seq = NEW.settled_ledger AND c.tx_hash = NEW.tx_hash) THEN
    RAISE EXCEPTION 'withdrawal % was not seen on the chain', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS name, p.proname AS short FROM pg_proc p
             JOIN pg_language l ON l.oid = p.prolang
            WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
              AND l.lanname = 'plpgsql'
              AND NOT EXISTS (SELECT 1 FROM pg_depend d
                               WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                                 AND d.deptype = 'e') LOOP
    EXECUTE format('ALTER FUNCTION %s SET enable_seqscan = off', f.name);
    -- Not once per entry, and by more than one key: planned every time.
    IF f.short IN ('withdrawal_hold','withdrawal_requested_ledger','withdrawal_attempt_guard',
                   'books_proof_guard','tenant_resume_guard','unexpected_outflow',
                   'pause_withdrawals','notice_lineage') THEN
      EXECUTE format('ALTER FUNCTION %s SET plan_cache_mode = force_custom_plan', f.name);
    END IF;
  END LOOP;
END $$;
