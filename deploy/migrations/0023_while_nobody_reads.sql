-- While nobody was reading, what payouts hold that is owed, and what was there before.

-- ---------------------------------------------------------------- texts

-- What is written is short. What was there before is what it is, and goes on: a webhook that was too
-- long could not even be leased, nor could any other with it.
CREATE FUNCTION too_long() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'this is too long for %', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END $$;
DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT q.name, string_agg(q.long, ' OR ' ORDER BY q.place) AS long,
           string_agg(format('(NEW.%1$I IS DISTINCT FROM OLD.%1$I AND %2$s)', q.col, q.long),
                      ' OR ' ORDER BY q.place) AS longer
      FROM (
    SELECT c.table_name AS name, c.column_name AS col, c.ordinal_position AS place,
           format(CASE c.data_type
             WHEN 'ARRAY' THEN 'cardinality(NEW.%1$I) > %2$s'
             WHEN 'jsonb' THEN 'octet_length(NEW.%1$I::text) > %2$s'
             ELSE 'octet_length(NEW.%1$I) > %2$s' END, c.column_name, COALESCE(l.most, 200)) AS long
      FROM information_schema.columns c
      JOIN information_schema.tables b USING (table_schema, table_name)
      LEFT JOIN (VALUES
        ('api_keys', 'name', 4000), ('assets', 'code', 200),
        ('audit_log', 'actor', 4000), ('audit_log', 'target', 4000),
        ('audit_log', 'detail', 200000),
        ('chain_events', 'spent_nonces', 4096),
        ('customers', 'external_ref', 2000),
        ('deployment', 'network_passphrase', 4000), ('deployment', 'lineage', 4000),
        ('deployment', 'lineage_signed', 4000),
        ('idempotency_keys', 'key', 2000), ('idempotency_keys', 'response_body', 100000),
        ('ignored_events', 'asset', 1000), ('unlisted_tokens', 'asset', 1000),
        ('ingest_cursor', 'error', 4000),
        ('ledger_entries', 'note', 4000),
        ('outbox', 'payload', 100000), ('outbox', 'last_error', 4000), ('outbox', 'subject', 400),
        ('reconciliations', 'detail', 200000),
        ('tenants', 'name', 4000), ('tenants', 'operator_key_ref', 4000),
        ('tenants', 'webhook_url', 8000), ('tenants', 'webhook_secret', 4000),
        ('tenants', 'webhook_secret_prev', 4000), ('tenants', 'withdrawals_paused_reason', 8000),
        ('transfers', 'memo', 2000),
        ('withdrawal_attempts', 'func_xdr', 100000), ('withdrawal_attempts', 'auth_xdr', 100000),
        ('withdrawal_attempts', 'reference', 2000), ('withdrawal_attempts', 'error', 4000),
        ('withdrawal_attempts', 'declared_by', 4000),
        ('withdrawals', 'idem_key', 2000), ('withdrawals', 'error', 4000)
      ) l (table_name, column_name, most)
        ON l.table_name = c.table_name AND l.column_name = c.column_name
     WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE'
       AND c.table_name <> 'schema_migrations'
       AND c.data_type IN ('text','bytea','jsonb','ARRAY')) q
     GROUP BY q.name
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t.name, t.name || '_short');
    EXECUTE format('CREATE TRIGGER short AFTER INSERT ON %I FOR EACH ROW WHEN (%s)
                      EXECUTE FUNCTION too_long()', t.name, t.long);
    EXECUTE format('CREATE TRIGGER short_still AFTER UPDATE ON %I FOR EACH ROW WHEN (%s)
                      EXECUTE FUNCTION too_long()', t.name, t.longer);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- reading

-- Whoever has not noticed yet that it went on. (A business starts like that which may have been there
-- before.)
ALTER TABLE ingest_cursor
  ADD COLUMN unnoticed_by_signer BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN unnoticed_by_comparer BOOLEAN NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION ingest_cursor_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  tip BIGINT;
BEGIN
  IF (NEW.tenant_id, NEW.stream) IS DISTINCT FROM (OLD.tenant_id, OLD.stream) THEN
    RAISE EXCEPTION 'cursors cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Whatever happened to this database while nobody was reading, it does not know. A disk may have
  -- been put back, and what was signed since is forgotten. (Clocks can be set back.)
  IF NEW.stream = 'main' AND (NEW.cursor, NEW.polled_at) IS DISTINCT FROM (OLD.cursor, OLD.polled_at)
     AND COALESCE(OLD.polled_at, OLD.advanced_at)
         NOT BETWEEN now() - interval '2 minutes' AND now() + interval '2 minutes' THEN
    NEW.unnoticed_by_signer := true;
    NEW.unnoticed_by_comparer := true;
  END IF;
  IF session_user <> 'muxledger_ingestor' THEN
    RETURN NEW;
  END IF;
  NEW.behind_ledger := GREATEST(OLD.behind_ledger, NEW.behind_ledger);
  IF NEW.advanced_at > now() THEN
    NEW.advanced_at := now();
  END IF;
  NEW.polled_at := LEAST(COALESCE(NEW.polled_at, OLD.polled_at), now());
  IF (NEW.cursor, NEW.ledger_seq) IS DISTINCT FROM (OLD.cursor, OLD.ledger_seq)
     AND (NEW.cursor !~ '^[0-9]{19}-[0-9]{10}$' OR NEW.ledger_seq < OLD.ledger_seq
          OR NEW.cursor COLLATE "C" < OLD.cursor COLLATE "C"
          OR (split_part(NEW.cursor, '-', 1)::bigint >> 32) - NEW.ledger_seq NOT IN (0, 1)) THEN
    RAISE EXCEPTION 'reading cannot go to % from here', NEW.cursor
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- What is not listed is not read further than what is. (The two take turns.)
  IF NEW.stream = 'unlisted' AND NEW.ledger_seq > OLD.ledger_seq THEN
    SELECT latest_ledger + 100 + 3 * COALESCE(EXTRACT(EPOCH FROM now() - advanced_at), 0) INTO tip
      FROM ingest_cursor WHERE tenant_id = NEW.tenant_id AND stream = 'main';
    IF NEW.ledger_seq > tip THEN
      RAISE EXCEPTION 'reading cannot go to % from here', NEW.cursor
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Somebody is reading, and if nobody was for a while, it has been noticed how far the chain was when
-- that went on.
CREATE FUNCTION reading_is_known(tenant UUID) RETURNS BOOLEAN LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT COALESCE((SELECT polled_at BETWEEN now() - interval '2 minutes' AND now() + interval '2 minutes'
                          AND NOT unnoticed_by_signer AND NOT unnoticed_by_comparer
                     FROM ingest_cursor WHERE tenant_id = tenant AND stream = 'main'), false)
$$;

-- As notice_lineage(): whoever signs and whoever compares, and the later one counts.
CREATE FUNCTION notice_reading(tip BIGINT) RETURNS BOOLEAN LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  compares BOOLEAN := session_user <> 'muxledger_withdrawals';
  signs BOOLEAN := session_user <> 'muxledger_reconciler';
  n INT;
BEGIN
  WITH due AS MATERIALIZED (
    -- (In the same order, whoever it is.)
    SELECT tenant_id FROM ingest_cursor
     WHERE stream = 'main'
       AND ((signs AND unnoticed_by_signer) OR (compares AND unnoticed_by_comparer))
     ORDER BY tenant_id FOR NO KEY UPDATE
  ), noticed AS (
    UPDATE ingest_cursor c
       SET behind_ledger = GREATEST(c.behind_ledger, tip, c.latest_ledger, c.ledger_seq),
           unnoticed_by_signer = c.unnoticed_by_signer AND NOT signs,
           unnoticed_by_comparer = c.unnoticed_by_comparer AND NOT compares
      FROM due
     WHERE c.tenant_id = due.tenant_id AND c.stream = 'main'
    RETURNING c.tenant_id, c.latest_ledger
  ), said AS (
    -- If that is not where whoever serves events is.
    INSERT INTO audit_log (tenant_id, actor, action, detail)
    SELECT tenant_id, 'system', 'reading.noticed',
           jsonb_build_object('ledger', tip, 'read_from', latest_ledger, 'noticed_by', session_user)
      FROM noticed WHERE tip > latest_ledger + 60
  )
  SELECT count(*) INTO n FROM noticed;
  RETURN n > 0;
END $$;

-- Whether there is something that has to be noticed, by whoever signs or compares.
CREATE FUNCTION nothing_to_notice() RETURNS BOOLEAN LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT lineage_is_known() AND NOT EXISTS (
           SELECT 1 FROM ingest_cursor
            WHERE stream = 'main'
              AND ((unnoticed_by_signer AND session_user <> 'muxledger_reconciler')
                   OR (unnoticed_by_comparer AND session_user <> 'muxledger_withdrawals')))
$$;

-- ---------------------------------------------------------------- payouts

-- Of a customer who owes something, payouts that were open when that turned out hold it. First those
-- that are least likely to be made all the same: that were never signed, then those whose signatures
-- were found not to have been used, then those of which somebody has said so, or that they were not
-- made, then those that are signed. Of each of these, the last that was asked for. A payout that
-- holds some of it is not made. If one of them is made after all, others hold it instead.
CREATE FUNCTION payouts_held_back(account UUID) RETURNS TABLE (payout UUID, amount NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET enable_seqscan = off AS $$
  WITH debt AS MATERIALIZED (SELECT owed($1) AS owed)
  SELECT w.id, LEAST(w.total, debt.owed - w.before)
    FROM debt, (
      SELECT x.id, x.total, COALESCE(sum(x.total) OVER (ORDER BY x.doubt, x.id DESC
               ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before
        FROM (
          SELECT y.id, y.amount + y.fee AS total, CASE
                   WHEN y.status = 'submitted' THEN 3
                   WHEN EXISTS (SELECT 1 FROM chain_events c WHERE c.withdrawal_id = y.id)
                     OR EXISTS (SELECT 1 FROM withdrawal_attempts a
                                 WHERE a.withdrawal_id = y.id AND a.declared_by IS NOT NULL) THEN 2
                   WHEN EXISTS (SELECT 1 FROM withdrawal_attempts a
                                 WHERE a.withdrawal_id = y.id) THEN 1
                   ELSE 0 END AS doubt
            FROM withdrawals y
           WHERE y.account_id = $1 AND y.unfunded > 0 AND y.status IN ('pending','submitted')) x) w
   WHERE debt.owed > w.before
   ORDER BY w.before
$$;

-- What a payout holds that is owed.
CREATE FUNCTION held_back(payout UUID) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT COALESCE((SELECT h.amount
                     FROM withdrawals w CROSS JOIN LATERAL payouts_held_back(w.account_id) h
                    WHERE w.id = $1 AND w.unfunded > 0 AND h.payout = w.id), 0)
$$;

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
    -- It follows from what the payout is, and nobody chooses one that was spent on something.
    NEW.nonce := free_nonce(NEW.tenant_id, NEW.idem_key);
    -- Whatever that was, it is not this, which nobody had asked for yet.
    IF EXISTS (SELECT 1 FROM chain_events
                WHERE tenant_id = NEW.tenant_id AND status = 'unexpected'
                  AND spent_nonces @> ARRAY[NEW.nonce]) THEN
      RAISE EXCEPTION 'the nonce of withdrawal % was spent before', NEW.id
        USING ERRCODE = 'integrity_constraint_violation';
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
  -- Nobody puts them off for long.
  IF session_user = 'muxledger_withdrawals'
     AND GREATEST(NEW.next_attempt_at, NEW.lease_until) > now() + interval '15 minutes'
     AND (NEW.next_attempt_at, NEW.lease_until)
         IS DISTINCT FROM (OLD.next_attempt_at, OLD.lease_until) THEN
    RAISE EXCEPTION 'withdrawal % cannot be put off for that long', NEW.id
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
  -- Nor by whoever signs, in a database that may have forgotten one.
  IF NEW.status = 'failed' AND session_user = 'muxledger_withdrawals' THEN
    IF NOT spent_elsewhere(NEW.id)
       AND NOT (lineage_is_known() AND reading_is_known(NEW.tenant_id) AND NOT EXISTS (
             SELECT 1 FROM chain_events
              WHERE tenant_id = NEW.tenant_id AND status = 'unexpected'
                AND spent_nonces @> ARRAY[NEW.nonce])
           AND EXISTS (
             SELECT 1 FROM ingest_cursor c
              WHERE c.tenant_id = NEW.tenant_id AND c.stream = 'main'
                AND (c.behind_ledger IS NULL OR c.ledger_seq >= c.behind_ledger)
                AND books_proven(NEW.tenant_id, NEW.asset_id, c.ledger_seq - 400))) THEN
      RAISE EXCEPTION 'withdrawal % may have been made', NEW.id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- What it holds and never came is taken back, which is not done from here.
    IF NEW.unfunded > 0 AND held_back(NEW.id) > 0 THEN
      RAISE EXCEPTION 'what withdrawal % holds never came', NEW.id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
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

CREATE OR REPLACE FUNCTION withdrawal_attempt_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  service BOOLEAN := session_user IN ('muxledger_api','muxledger_ingestor','muxledger_withdrawals',
                                      'muxledger_reconciler','muxledger_webhooks');
  payout RECORD;
  reached BIGINT;
  tip BIGINT;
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
              AND NOT service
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
  SELECT status, asset_id, settled_ledger, withdrawals.tx_hash INTO payout
    FROM withdrawals WHERE id = NEW.withdrawal_id;
  IF NEW.state = 'landed' AND (TG_OP = 'INSERT' OR OLD.state <> 'landed')
     AND payout.status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'withdrawal % was not seen on the chain', NEW.withdrawal_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  IF (TG_OP = 'INSERT' AND NEW.state = 'live') OR (TG_OP = 'UPDATE' AND NEW.state = 'dead'
                                                   AND OLD.state = 'live') THEN
    SELECT ledger_seq, GREATEST(ledger_seq, latest_ledger) INTO reached, tip
      FROM ingest_cursor WHERE tenant_id = NEW.tenant_id AND stream = 'main';
  END IF;
  -- What is signed was waiting to be, and is valid for hours at the most. (From where ingestion
  -- is, which may be a little behind.)
  IF TG_OP = 'INSERT' AND NEW.state = 'live'
     AND (payout.status IS DISTINCT FROM 'pending' OR NEW.signed_ledger > tip + 1000
          OR NEW.expiration_ledger > NEW.signed_ledger + 11000) THEN
    RAISE EXCEPTION 'withdrawal % cannot be signed like that', NEW.withdrawal_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.state = 'live' THEN
    IF held_back(NEW.withdrawal_id) > 0 THEN
      RAISE EXCEPTION 'what withdrawal % holds never came', NEW.withdrawal_id
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  -- What has expired unused: all of the ledgers in which it was valid were read, and the books
  -- were right afterwards. Nobody's word is enough for that.
  IF TG_OP = 'UPDATE' AND NEW.state = 'dead' AND OLD.state = 'live'
     AND NOT COALESCE(reached >= NEW.expiration_ledger
                      AND books_proven(NEW.tenant_id, payout.asset_id, NEW.expiration_ledger), false) THEN
    RAISE EXCEPTION 'attempt % can still land', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF service AND NEW.declared_by IS NOT NULL THEN
    RAISE EXCEPTION 'attempt % is not written off from here', NEW.id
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

-- ---------------------------------------------------------------- losses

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
     OR (session_user = 'muxledger_api' AND e.reason NOT IN ('transfer','assignment','repayment'))
     OR session_user IN ('muxledger_withdrawals','muxledger_reconciler','muxledger_webhooks') THEN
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
    -- One payer, and what is borne once. (Whose payment it is, is known when both are there.)
    IF EXISTS (SELECT 1 FROM (SELECT account_id FROM ledger_entries
                               WHERE txn_id = e.txn_id OFFSET 0) x
                WHERE x.account_id = e.account_id) THEN
      RETURN false;
    END IF;
    SELECT * INTO c FROM chain_events WHERE id = e.ref_id::bigint;
    IF session_user NOT IN ('muxledger_ingestor','muxledger_api') THEN
      -- Whoever bears a loss, as far as there is one. Somebody at the command line says who.
      RETURN COALESCE(c.tenant_id = e.tenant_id AND c.asset_id = account.asset_id
        AND CASE account.kind
              WHEN 'suspense' THEN e.amount > 0
                AND e.amount <= GREATEST(short_of(c.id), spent_of(c.id))
              WHEN 'world' THEN false
              ELSE e.amount < 0 END, false);
    END IF;
    -- Services see to it that nobody has twice what they had spent, and to nothing else.
    RETURN COALESCE(c.tenant_id = e.tenant_id AND c.asset_id = account.asset_id
      AND c.direction = 'in' AND c.status = 'void' AND c.customer_id IS NOT NULL
      AND EXISTS (
            SELECT 1 FROM chain_events x
             WHERE x.tenant_id = c.tenant_id AND x.event_id = c.event_id AND x.direction = 'in'
               AND x.status = 'credited' AND x.customer_id = c.customer_id)
      AND CASE account.kind
            WHEN 'customer' THEN e.amount < 0 AND account.customer_id = c.customer_id
            WHEN 'suspense' THEN e.amount > 0 AND e.amount <= spent_of(c.id) END, false);
  END IF;

  -- Once. (The account is locked, so nobody else is adding the same at this moment.) A payout
  -- as often as it was said to have been made.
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
                    AND (SELECT count(*) > before AND bool_or(x.status = 'settled')
                           FROM (SELECT status FROM chain_events
                                  WHERE withdrawal_id = w.id OFFSET 0) x)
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

-- What a customer was charged before payments had names may have been for a payout that had been
-- forgotten: so it says if the key that was given for it is that event, or its transaction, and so it
-- is taken if it is the same amount. That was no payment of what they owed.
CREATE FUNCTION adjustment_id(tenant UUID, key TEXT) RETURNS UUID LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT encode(set_byte(set_byte(d, 6, (get_byte(d, 6) & 15) | 128), 8, (get_byte(d, 8) & 63) | 128),
                'hex')::uuid
    FROM (SELECT substr(sha256(convert_to(tenant::text, 'UTF8') || '\x00'::bytea
                               || convert_to('adjust', 'UTF8') || '\x00'::bytea
                               || convert_to(key, 'UTF8')), 1, 16) AS d) q
$$;
DO $$
DECLARE
  own TIMESTAMPTZ := now();
  payment RECORD;
  step RECORD;
  part NUMERIC;
  rest NUMERIC;
  more NUMERIC;
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    SELECT COALESCE(min(applied_at), own) INTO own FROM schema_migrations WHERE name LIKE '0020%';
  END IF;
  ALTER TABLE chain_events DISABLE TRIGGER chain_event_guard;
  ALTER TABLE chain_events DISABLE TRIGGER chain_event_paid_fixed;
  FOR payment IN
    WITH gone AS MATERIALIZED (
      SELECT c.id, c.asset_id, c.amount, c.created_at,
             adjustment_id(c.tenant_id, c.event_id) AS by_event,
             adjustment_id(c.tenant_id, c.tx_hash) AS by_transaction
        FROM chain_events c WHERE c.status = 'unexpected'
    )
    SELECT p.amount, v.asset_id, v.customer_id, x.id AS outflow
      FROM (SELECT DISTINCT tenant_id, asset_id, customer_id FROM chain_events
             WHERE status = 'void' AND direction = 'in' AND paid_before > 0) v
      JOIN ledger_accounts a ON a.tenant_id = v.tenant_id AND a.asset_id = v.asset_id
                            AND a.customer_id = v.customer_id
      JOIN ledger_accounts s ON s.tenant_id = v.tenant_id AND s.asset_id = v.asset_id
                            AND s.kind = 'suspense'
      JOIN ledger_entries o ON o.account_id = a.id AND o.reason = 'adjust' AND o.created_at < own
      JOIN ledger_entries p ON p.txn_id = o.txn_id AND p.account_id = s.id AND p.amount > 0
     CROSS JOIN LATERAL (
       SELECT g.id FROM gone g
        WHERE g.asset_id = v.asset_id AND g.created_at < p.created_at
          AND (g.amount = p.amount OR p.txn_id IN (g.by_event, g.by_transaction))
        ORDER BY g.amount = p.amount, g.id LIMIT 1) x
     ORDER BY p.id
  LOOP
    rest := payment.amount;
    more := LEAST(payment.amount, short_of(payment.outflow));
    FOR step IN
      SELECT c.id, c.paid_before, c.covered_before FROM chain_events c
       WHERE c.asset_id = payment.asset_id AND c.customer_id = payment.customer_id
         AND c.status = 'void' AND c.direction = 'in' AND c.paid_before > 0
         -- (Those that were credited again have been charged for.)
         AND NOT EXISTS (SELECT 1 FROM chain_events n
                          WHERE n.tenant_id = c.tenant_id AND n.event_id = c.event_id
                            AND n.direction = 'in' AND n.status = 'credited'
                            AND n.customer_id = c.customer_id)
       ORDER BY c.id DESC
    LOOP
      part := LEAST(rest, step.paid_before);
      UPDATE chain_events SET paid_before = paid_before - part WHERE id = step.id;
      rest := rest - part;
      -- What it was for is what it has settled.
      part := LEAST(part, more, step.covered_before);
      UPDATE chain_events SET covered_before = covered_before - part WHERE id = step.id;
      UPDATE chain_events SET covered_before = covered_before + part WHERE id = payment.outflow;
      more := more - part;
    END LOOP;
  END LOOP;
  ALTER TABLE chain_events ENABLE TRIGGER chain_event_guard;
  ALTER TABLE chain_events ENABLE TRIGGER chain_event_paid_fixed;
END $$;
DROP FUNCTION adjustment_id(UUID, TEXT);

-- Until now only some of the payouts were marked that were open when it turned out that something which
-- had been spent never came.
UPDATE withdrawals w SET unfunded = w.amount + w.fee
  FROM (SELECT a.id AS account, max(e.created_at) AS found
          FROM chain_events c
          JOIN ledger_accounts a ON a.tenant_id = c.tenant_id AND a.asset_id = c.asset_id
                                AND a.customer_id = c.customer_id
          JOIN ledger_entries e ON e.ref_type = 'chain_event' AND e.ref_id = c.id::text
                               AND e.reason = 'void' AND e.amount < 0
          JOIN ledger_accounts s ON s.id = e.account_id AND s.kind = 'suspense'
         WHERE c.status = 'void' AND c.direction = 'in'
         GROUP BY a.id) d
 WHERE w.account_id = d.account AND w.status IN ('pending','submitted') AND w.created_at <= d.found
   AND owed(d.account) > 0;

-- So that it shows if somebody changes that.
INSERT INTO audit_log (tenant_id, actor, action, target, detail)
SELECT tenant_id, 'system', 'event.settled_before', id::text,
       jsonb_build_object('covered', covered_before::text, 'paid', paid_before::text)
  FROM chain_events WHERE covered_before > 0 OR paid_before > 0 ORDER BY id;

-- ---------------------------------------------------------------- what services may say

-- What was found is an object, also if it is nothing.
ALTER TABLE reconciliations DISABLE TRIGGER reconciliations_fixed;
UPDATE reconciliations SET detail = '{}' WHERE jsonb_typeof(detail) <> 'object';
ALTER TABLE reconciliations ENABLE TRIGGER reconciliations_fixed;
ALTER TABLE reconciliations
  ADD CONSTRAINT reconciliations_detail CHECK (jsonb_typeof(detail) = 'object');

-- Nobody puts them off for long, or holds them for ever. The API can have them sent again, and no more.
CREATE OR REPLACE FUNCTION outbox_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_api'
     AND ((NEW.delivered_at, NEW.failed_at, NEW.first_try_at, NEW.lease_until)
            IS DISTINCT FROM (NULL, NULL, NULL, NULL)
          OR NEW.attempts <> 0 OR NEW.next_try_at > now()
          OR (NEW.last_status, NEW.last_error) IS DISTINCT FROM (OLD.last_status, OLD.last_error)) THEN
    RAISE EXCEPTION 'webhook % can be sent again from here, and no more', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF session_user = 'muxledger_webhooks'
     AND (NEW.lease_until > now() + interval '15 minutes' OR NEW.next_try_at > now() + interval '2 hours')
     AND (NEW.lease_until, NEW.next_try_at) IS DISTINCT FROM (OLD.lease_until, OLD.next_try_at) THEN
    RAISE EXCEPTION 'webhook % cannot be put off for that long', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION too_long(), reading_is_known(UUID), notice_reading(BIGINT),
  nothing_to_notice(), payouts_held_back(UUID), held_back(UUID) FROM PUBLIC;
