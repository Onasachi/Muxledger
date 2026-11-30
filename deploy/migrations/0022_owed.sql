-- Who owes what, how long a text can be, and what is not for services to choose.

-- ---------------------------------------------------------------- losses

-- What others bear makes up for what is missing. It is no payment by whoever spent it: their
-- payouts that were to be paid out with it are not made because of that, and what those held is
-- taken back when they are cancelled. Whoever has borne it can be given that.

-- What they had paid back themselves, before payments had names.
ALTER TABLE chain_events ADD COLUMN paid_before NUMERIC(39,0) NOT NULL DEFAULT 0
  CHECK (paid_before >= 0 AND paid_before <> 'NaN');

-- What its customer had spent of a deposit that was undone, and has not paid back themselves.
CREATE OR REPLACE FUNCTION spent_of(event BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT GREATEST(0, -COALESCE(sum(e.amount), 0) - c.paid_before)
    FROM chain_events c
    LEFT JOIN LATERAL (
      SELECT x.amount
        FROM (SELECT txn_id, account_id, amount, reason FROM ledger_entries
               WHERE ref_type = 'chain_event' AND ref_id = event::text OFFSET 0) x
        JOIN ledger_accounts a ON a.id = x.account_id AND a.kind = 'suspense'
       WHERE x.reason = 'void' OR (x.reason = 'repayment' AND EXISTS (
               SELECT 1 FROM (SELECT account_id FROM ledger_entries
                               WHERE txn_id = x.txn_id OFFSET 0) o
                 JOIN ledger_accounts b ON b.id = o.account_id
                WHERE b.customer_id = c.customer_id))) e ON true
   WHERE c.id = event AND c.direction = 'in' AND c.status = 'void' AND c.customer_id IS NOT NULL
   GROUP BY c.id, c.paid_before
$$;

-- What the customer of an account has spent of what never came, and not paid back.
CREATE OR REPLACE FUNCTION owed(account UUID) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT COALESCE(sum(spent_of(c.id)), 0)
    FROM ledger_accounts a
    JOIN chain_events c ON c.customer_id = a.customer_id AND c.asset_id = a.asset_id
                       AND c.status = 'void' AND c.direction = 'in'
   WHERE a.id = account
$$;

-- What 0021 took for settled was guessed. It is found out again: what was settled then is what was
-- taken for settled then, because everything that was missing was what suspense was short of.
CREATE FUNCTION lost_before(asset UUID, until TIMESTAMPTZ)
RETURNS TABLE (event BIGINT, paid NUMERIC, lost NUMERIC) LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT c.id, c.paid_before, -sum(e.amount)
    FROM chain_events c
    JOIN ledger_entries e ON e.ref_type = 'chain_event' AND e.ref_id = c.id::text
                         AND e.reason IN ('outflow','void','repayment') AND e.created_at < until
    JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'suspense'
   WHERE c.asset_id = asset AND c.status IN ('void','unexpected')
     AND (c.direction = 'out' OR c.customer_id IS NOT NULL)
   GROUP BY c.id
  HAVING sum(e.amount) < 0
   ORDER BY c.id
$$;
DO $$
DECLARE
  -- Since when payments have names: first those of whoever owed something, then everybody's.
  own TIMESTAMPTZ := now();
  named TIMESTAMPTZ := now();
  debtor RECORD;
  asset RECORD;
  step RECORD;
  ids BIGINT[];
  due NUMERIC[];
  paid NUMERIC[];
  i INT;
  rest NUMERIC;
  part NUMERIC;
  settled NUMERIC;
  held NUMERIC;
  waiting NUMERIC;
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    SELECT COALESCE(min(applied_at) FILTER (WHERE name LIKE '0020%'), own),
           COALESCE(min(applied_at) FILTER (WHERE name LIKE '0021%'), named)
      INTO own, named FROM schema_migrations;
  END IF;
  ALTER TABLE chain_events DISABLE TRIGGER chain_event_guard;

  -- What customers paid back themselves, in the order in which it happened: what they had spent of
  -- what was undone, what they paid by name, and what they paid for nothing in particular. If it is
  -- not clear, they have not paid it: what went out again later, to whomever, may have been that.
  FOR debtor IN
    SELECT DISTINCT c.asset_id, c.customer_id, a.id AS account, s.id AS suspense
      FROM chain_events c
      JOIN ledger_accounts a ON a.tenant_id = c.tenant_id AND a.asset_id = c.asset_id
                            AND a.customer_id = c.customer_id
      JOIN ledger_accounts s ON s.tenant_id = c.tenant_id AND s.asset_id = c.asset_id
                            AND s.kind = 'suspense'
     WHERE c.status = 'void' AND c.direction = 'in'
  LOOP
    ids := '{}';
    due := '{}';
    paid := '{}';
    FOR step IN
      SELECT e.id, c.id AS event, e.amount
        FROM chain_events c
        JOIN ledger_entries e ON e.ref_type = 'chain_event' AND e.ref_id = c.id::text
                             AND e.account_id = debtor.suspense
       WHERE c.customer_id = debtor.customer_id AND c.asset_id = debtor.asset_id
         AND c.status = 'void' AND c.direction = 'in' AND e.created_at < own
         AND (e.reason = 'void' OR (e.reason = 'repayment' AND EXISTS (
               SELECT 1 FROM ledger_entries o
                WHERE o.txn_id = e.txn_id AND o.account_id = debtor.account)))
      UNION ALL
      -- (Payouts that were cancelled took it back as well.)
      SELECT e.id, NULL, e.amount
        FROM ledger_entries o
        JOIN ledger_entries e ON e.txn_id = o.txn_id AND e.account_id = debtor.suspense
       WHERE o.account_id = debtor.account AND o.created_at < own AND e.amount > 0
         AND (o.reason = 'adjust' OR (o.reason = 'void' AND o.ref_type = 'withdrawal'))
      UNION ALL
      SELECT id, NULL, amount FROM ledger_entries
       WHERE account_id = debtor.suspense AND reason = 'adjust' AND amount < 0
         AND created_at < own
      ORDER BY 1
    LOOP
      IF step.event IS NOT NULL THEN
        i := array_position(ids, step.event);
        IF i IS NULL THEN
          ids := ids || step.event;
          due := due || 0::numeric;
          paid := paid || 0::numeric;
          i := cardinality(ids);
        END IF;
        due[i] := GREATEST(0, due[i] - step.amount);
        CONTINUE;
      END IF;
      rest := abs(step.amount);
      FOR n IN 1..cardinality(ids) LOOP
        IF step.amount > 0 THEN
          part := LEAST(rest, due[n]);
          due[n] := due[n] - part;
          paid[n] := paid[n] + part;
        ELSE
          i := cardinality(ids) + 1 - n;
          part := LEAST(rest, paid[i]);
          due[i] := due[i] + part;
          paid[i] := paid[i] - part;
        END IF;
        rest := rest - part;
      END LOOP;
    END LOOP;
    FOR n IN 1..cardinality(ids) LOOP
      UPDATE chain_events SET paid_before = paid[n] WHERE id = ids[n] AND paid[n] > 0;
    END LOOP;
  END LOOP;
  -- What had been credited again before that was charged for by whoever did it, if at all.
  UPDATE chain_events v SET paid_before = v.paid_before + spent_of(v.id)
   WHERE v.status = 'void' AND v.direction = 'in' AND v.customer_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM chain_events c
                  WHERE c.tenant_id = v.tenant_id AND c.event_id = v.event_id AND c.direction = 'in'
                    AND c.status = 'credited' AND c.customer_id = v.customer_id
                    AND c.created_at < own)
     AND spent_of(v.id) > 0;

  FOR asset IN
    SELECT DISTINCT c.tenant_id, c.asset_id AS id, s.id AS suspense
      FROM chain_events c
      JOIN ledger_accounts s ON s.tenant_id = c.tenant_id AND s.asset_id = c.asset_id
                            AND s.kind = 'suspense'
     WHERE c.status IN ('void','unexpected')
  LOOP
    UPDATE chain_events SET covered_before = 0 WHERE asset_id = asset.id AND covered_before <> 0;
    SELECT COALESCE(sum(amount), 0) INTO held
      FROM ledger_entries WHERE account_id = asset.suspense AND created_at < named;
    SELECT COALESCE(sum(c.amount), 0) INTO waiting
      FROM chain_events c
     WHERE c.asset_id = asset.id AND c.direction = 'in' AND c.created_at < named
       AND (c.status = 'suspense' OR c.resolved_at >= named
            OR (c.status = 'void' AND c.customer_id IS NULL AND EXISTS (
                  SELECT 1 FROM ledger_entries e
                   WHERE e.ref_type = 'chain_event' AND e.ref_id = c.id::text
                     AND e.reason = 'void' AND e.created_at >= named)));
    SELECT COALESCE(sum(l.lost), 0) - GREATEST(0, waiting - held) INTO settled
      FROM lost_before(asset.id, named) l;
    CONTINUE WHEN settled <= 0;
    rest := settled;
    -- First what they had paid themselves, then what had been missing longest.
    FOR step IN SELECT l.event, LEAST(l.lost, l.paid) AS amount
                  FROM lost_before(asset.id, named) l ORDER BY l.event LOOP
      part := LEAST(rest, step.amount);
      UPDATE chain_events SET covered_before = part WHERE id = step.event AND part > 0;
      rest := rest - part;
    END LOOP;
    FOR step IN SELECT l.event, l.lost - c.covered_before AS amount
                  FROM lost_before(asset.id, named) l JOIN chain_events c ON c.id = l.event
                 ORDER BY l.event LOOP
      part := LEAST(rest, step.amount);
      UPDATE chain_events SET covered_before = covered_before + part
       WHERE id = step.event AND part > 0;
      rest := rest - part;
    END LOOP;
    INSERT INTO audit_log (tenant_id, actor, action, target, detail)
    VALUES (asset.tenant_id, 'system', 'losses.settled_before', asset.id::text,
            jsonb_build_object('amount', (settled - rest)::text));
  END LOOP;
  ALTER TABLE chain_events ENABLE TRIGGER chain_event_guard;
END $$;
DROP FUNCTION lost_before(UUID, TIMESTAMPTZ);

CREATE FUNCTION chain_event_paid() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'nothing of event % was paid before', NEW.event_id
    USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER chain_event_paid BEFORE INSERT ON chain_events
  FOR EACH ROW WHEN (NEW.paid_before <> 0) EXECUTE FUNCTION chain_event_paid();
CREATE TRIGGER chain_event_paid_fixed BEFORE UPDATE ON chain_events
  FOR EACH ROW WHEN (NEW.paid_before <> OLD.paid_before) EXECUTE FUNCTION chain_event_paid();

-- ---------------------------------------------------------------- texts

-- A text can be a gigabyte, and take next to no room. Whoever reads it runs out of memory.
DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT c.table_name AS name, string_agg(
             format(CASE c.data_type
               WHEN 'ARRAY' THEN 'cardinality(%1$I) <= %2$s'
               WHEN 'jsonb' THEN 'octet_length(%1$I::text) <= %2$s'
               ELSE 'octet_length(%1$I) <= %2$s' END, c.column_name, COALESCE(l.most, 200)),
             ' AND ' ORDER BY c.ordinal_position) AS short
      FROM information_schema.columns c
      JOIN information_schema.tables b USING (table_schema, table_name)
      LEFT JOIN (VALUES
        ('api_keys', 'name', 4000), ('assets', 'code', 200),
        ('audit_log', 'actor', 4000), ('audit_log', 'target', 4000),
        ('audit_log', 'detail', 200000),
        ('chain_events', 'spent_nonces', 4096),
        ('customers', 'external_ref', 2000),
        ('deployment', 'network_passphrase', 4000), ('deployment', 'lineage', 4000),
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
       AND c.data_type IN ('text','bytea','jsonb','ARRAY')
     GROUP BY c.table_name
  LOOP
    -- (What is there was let in by somebody who did not know that.)
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID',
                   t.name, t.name || '_short', t.short);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- payouts

-- The nonce of a payout: as in payoutNonce(), an HMAC with SHA-256.
CREATE FUNCTION payout_nonce(key BYTEA, account TEXT, payout TEXT, salt INT) RETURNS BIGINT
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  nul CONSTANT BYTEA := '\x00';
  block BYTEA := CASE WHEN length(key) > 64 THEN sha256(key) ELSE key END;
  inner_pad BYTEA;
  outer_pad BYTEA;
BEGIN
  block := block || decode(repeat('00', 64 - length(block)), 'hex');
  inner_pad := block;
  outer_pad := block;
  FOR i IN 0..63 LOOP
    inner_pad := set_byte(inner_pad, i, get_byte(block, i) # 54);
    outer_pad := set_byte(outer_pad, i, get_byte(block, i) # 92);
  END LOOP;
  RETURN ('x' || encode(substr(sha256(outer_pad || sha256(inner_pad
      || convert_to('muxledger payout', 'UTF8') || nul || convert_to(account, 'UTF8') || nul
      || convert_to(payout, 'UTF8') || nul || convert_to(salt::text, 'UTF8'))), 1, 8), 'hex')
    )::bit(64)::bigint;
END $$;

-- Of two that share their first choice, which nobody has seen, the second gets another one.
CREATE FUNCTION free_nonce(tenant UUID, payout TEXT) RETURNS BIGINT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET enable_seqscan = off SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  business RECORD;
  candidate BIGINT;
  salt INT := 0;
BEGIN
  SELECT nonce_key, account_c INTO business FROM tenants WHERE id = tenant;
  LOOP
    candidate := payout_nonce(business.nonce_key, business.account_c, payout, salt);
    EXIT WHEN NOT EXISTS (SELECT 1 FROM withdrawals
                           WHERE tenant_id = tenant AND nonce = candidate);
    salt := salt + 1;
  END LOOP;
  RETURN candidate;
END $$;

-- The number in an address that has one: the last eight bytes of what an M or W strkey is about.
CREATE FUNCTION muxed_id_of(address TEXT) RETURNS NUMERIC
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  letters CONSTANT TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  bits TEXT := '';
  id BIGINT;
BEGIN
  IF address !~ '^[MW][A-Z2-7]{68}$' THEN
    RETURN NULL;
  END IF;
  FOR n IN 1..69 LOOP
    bits := bits || (strpos(letters, substr(address, n, 1)) - 1)::bit(5)::text;
  END LOOP;
  id := substr(bits, 265, 64)::bit(64)::bigint;
  RETURN CASE WHEN id < 0 THEN id + 18446744073709551616 ELSE id END;
END $$;

-- The nonce of a payout was spent on something that is not that payout, and that has been compared
-- with the chain. As in spentElsewhere().
CREATE FUNCTION spent_elsewhere(payout UUID) RETURNS BOOLEAN LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT COALESCE(bool_and(
           e.ledger_seq <= LEAST(a.ledger_seq, own.ledger_seq)
           AND NOT (e.asset_id = w.asset_id AND e.amount = w.amount AND CASE e.event_type
             WHEN 'clawback' THEN false
             WHEN 'burn' THEN s.issuer IS NOT DISTINCT FROM w.destination_base
             ELSE e.to_addr = w.destination_base
                  AND e.to_muxed_id IS NOT DISTINCT FROM muxed_id_of(w.destination) END)), false)
    FROM withdrawals w
   CROSS JOIN LATERAL (
      SELECT * FROM chain_events x
       WHERE x.tenant_id = w.tenant_id AND x.status = 'unexpected'
         AND x.spent_nonces @> ARRAY[w.nonce] OFFSET 0) e
    JOIN assets s ON s.id = e.asset_id
    JOIN event_audits a ON a.tenant_id = e.tenant_id AND a.asset_id = e.asset_id
    JOIN event_audits own ON own.tenant_id = e.tenant_id AND own.asset_id = w.asset_id
   WHERE w.id = payout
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
  IF session_user = 'muxledger_withdrawals' AND (NEW.next_attempt_at > now() + interval '1 day'
                                                 OR NEW.lease_until > now() + interval '1 day') THEN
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
       AND NOT (lineage_is_known() AND NOT EXISTS (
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
    IF NEW.unfunded > 0 AND owed(NEW.account_id) > 0 THEN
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

-- ---------------------------------------------------------------- databases that were replaced

-- Whoever is the first to notice says when that was, and one of them may have been taken over. So
-- it is noticed by whoever compares and by whoever signs, and the later one counts.
ALTER TABLE deployment ADD COLUMN lineage_signed TEXT NOT NULL DEFAULT current_lineage()
  CHECK (octet_length(lineage_signed) <= 4000);
UPDATE deployment SET lineage_signed = lineage;

CREATE OR REPLACE FUNCTION lineage_is_known() RETURNS BOOLEAN LANGUAGE sql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM deployment
                      WHERE lineage <> current_lineage() OR lineage_signed <> current_lineage())
$$;

CREATE OR REPLACE FUNCTION notice_lineage(tip BIGINT) RETURNS BOOLEAN LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off
SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  compares BOOLEAN := session_user <> 'muxledger_withdrawals';
  signs BOOLEAN := session_user <> 'muxledger_reconciler';
  known deployment;
BEGIN
  SELECT * INTO known FROM deployment FOR UPDATE;
  IF NOT FOUND OR NOT ((compares AND known.lineage <> current_lineage())
                       OR (signs AND known.lineage_signed <> current_lineage())) THEN
    RETURN false;
  END IF;
  UPDATE ingest_cursor SET behind_ledger = GREATEST(behind_ledger, tip, latest_ledger, ledger_seq)
   WHERE stream = 'main';
  UPDATE deployment
     SET lineage = CASE WHEN compares THEN current_lineage() ELSE lineage END,
         lineage_signed = CASE WHEN signs THEN current_lineage() ELSE lineage_signed END;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  SELECT id, 'system', 'database.replaced',
         jsonb_build_object('before', CASE WHEN compares THEN known.lineage ELSE known.lineage_signed END,
                            'after', current_lineage(), 'ledger', tip, 'noticed_by', session_user)
    FROM tenants;
  RETURN true;
END $$;

-- ---------------------------------------------------------------- customers

-- The address that leads to a customer: as in encodeMuxedContract(), the account of the business
-- and a 64-bit number, as a strkey.
CREATE FUNCTION deposit_address(account TEXT, id NUMERIC) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  letters CONSTANT TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  bits TEXT := '';
  address TEXT := '';
  crc INT := 0;
BEGIN
  FOR n IN 1..length(account) LOOP
    bits := bits || (strpos(letters, substr(account, n, 1)) - 1)::bit(5)::text;
  END LOOP;
  -- What it is (W), the account without what it is and without its checksum, and the number.
  bits := '10110000' || substr(bits, 9, 256)
    || (CASE WHEN id > 9223372036854775807 THEN id - 18446744073709551616 ELSE id END
       )::bigint::bit(64)::text;
  FOR n IN 0..40 LOOP
    crc := crc # (substr(bits, n * 8 + 1, 8)::bit(8)::int << 8);
    FOR m IN 1..8 LOOP
      crc := ((crc << 1) # (CASE WHEN crc & 32768 <> 0 THEN 4129 ELSE 0 END)) & 65535;
    END LOOP;
  END LOOP;
  bits := bits || (crc & 255)::bit(8)::text || (crc >> 8)::bit(8)::text || '0';
  FOR n IN 0..68 LOOP
    address := address || substr(letters, substr(bits, n * 5 + 1, 5)::bit(5)::int + 1, 1);
  END LOOP;
  RETURN address;
END $$;

-- It is for nobody to choose, and the API has the number that comes next.
CREATE FUNCTION customer_address() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  address TEXT;
BEGIN
  SELECT deposit_address(account_c, NEW.muxed_id) INTO address
    FROM tenants WHERE id = NEW.tenant_id;
  IF NEW.address_w <> address THEN
    RAISE EXCEPTION 'the address of customer % is another one', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.address_w := address;
  IF session_user = 'muxledger_api' AND div(NEW.muxed_id, 1000000000) IS DISTINCT FROM (
       SELECT next - 1 FROM deposit_id_counters WHERE tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'customer % cannot have that number', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_address BEFORE INSERT ON customers
  FOR EACH ROW EXECUTE FUNCTION customer_address();

-- ---------------------------------------------------------------- what services may say

-- What is said to be a transfer is one.
CREATE OR REPLACE FUNCTION transfer_whole() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  IF (SELECT count(*) FILTER (WHERE e.reason = 'transfer') <> 2 OR count(*) <> 2
        FROM (SELECT reason FROM ledger_entries WHERE txn_id = NEW.id OFFSET 0) e) THEN
    RAISE EXCEPTION 'transfer % was not entered', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;

-- Others say what they have done, in their own name.
CREATE OR REPLACE FUNCTION audit_log_sender() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_api' AND (NEW.actor !~ '^api_key:' OR NEW.action NOT IN
       ('withdrawals.paused','withdrawals.resumed','suspense.assigned','customer.active',
        'customer.disabled')) THEN
    RAISE EXCEPTION '% is not done from here', NEW.action
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION pause_withdrawals(tenant UUID, why TEXT, who TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET enable_seqscan = off SET plan_cache_mode = force_custom_plan AS $$
BEGIN
  IF session_user IN ('muxledger_ingestor','muxledger_withdrawals','muxledger_reconciler') THEN
    who := 'system';
  END IF;
  why := left(replace(why, '; ', ', '), 1000);
  UPDATE tenants
     SET withdrawals_paused_at = clock_timestamp(),
         withdrawals_paused_reason = CASE
           WHEN withdrawals_paused_at IS NULL THEN why
           WHEN why = ANY (string_to_array(withdrawals_paused_reason, '; ')) THEN withdrawals_paused_reason
           ELSE right(withdrawals_paused_reason || '; ' || why, 1000) END
   WHERE id = tenant
     AND (withdrawals_paused_at IS NULL OR who <> 'system'
          OR why <> ALL (string_to_array(withdrawals_paused_reason, '; ')));
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, who, 'withdrawals.paused', jsonb_build_object('reason', why));
  RETURN true;
END $$;

-- What was compared was compared. Whether it has to be again is for others to say.
CREATE OR REPLACE FUNCTION event_audit_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  IF session_user = 'muxledger_reconciler' AND (NEW.ledger_seq < OLD.ledger_seq
       OR (NEW.ledger_seq > OLD.ledger_seq
           AND NEW.ledger_seq > (SELECT ledger_seq FROM ingest_cursor
                                  WHERE tenant_id = NEW.tenant_id AND stream = 'main'))) THEN
    RAISE EXCEPTION 'ledger % was not read', NEW.ledger_seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- Nobody puts them off for long, or holds them for ever.
CREATE FUNCTION outbox_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user IN ('muxledger_api','muxledger_webhooks')
     AND GREATEST(NEW.lease_until, NEW.next_try_at) > now() + interval '1 day'
     AND (NEW.lease_until, NEW.next_try_at) IS DISTINCT FROM (OLD.lease_until, OLD.next_try_at) THEN
    RAISE EXCEPTION 'webhook % cannot be put off for that long', NEW.event_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_guard BEFORE UPDATE ON outbox
  FOR EACH ROW EXECUTE FUNCTION outbox_guard();

-- What is not listed is kept in the order in which it came, and nothing comes from where nobody
-- has read yet.
CREATE FUNCTION unlisted_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  named TEXT := CASE TG_TABLE_NAME WHEN 'ignored_events' THEN to_jsonb(NEW) ->> 'event_id'
                                   ELSE to_jsonb(NEW) ->> 'last_event_id' END;
BEGIN
  IF session_user = 'muxledger_ingestor'
     AND (named !~ '^[0-9]{19}-[0-9]{10}$'
          OR (split_part(named, '-', 1)::bigint >> 32) > 1 + (
               SELECT ledger_seq FROM ingest_cursor
                WHERE tenant_id = NEW.tenant_id AND stream = 'unlisted')) THEN
    RAISE EXCEPTION 'event % has not been read', named
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER unlisted_guard BEFORE INSERT ON ignored_events
  FOR EACH ROW EXECUTE FUNCTION unlisted_guard();
CREATE TRIGGER unlisted_guard BEFORE INSERT OR UPDATE ON unlisted_tokens
  FOR EACH ROW EXECUTE FUNCTION unlisted_guard();

REVOKE ALL ON FUNCTION payout_nonce(BYTEA, TEXT, TEXT, INT), free_nonce(UUID, TEXT),
  spent_elsewhere(UUID), muxed_id_of(TEXT), deposit_address(TEXT, NUMERIC), chain_event_paid(),
  customer_address(), outbox_guard(), unlisted_guard() FROM PUBLIC;
