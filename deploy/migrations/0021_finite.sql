-- What a row can say, what was lost, and whose word is enough.

-- ---------------------------------------------------------------- values

-- A number can be no number, a time can be forever, and a list can have nothing in it. No
-- comparison refuses them (`balance - NaN >= 0` is true), and nothing that reads them goes on.
DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT c.table_name AS name, string_agg(
             format(CASE c.data_type
               WHEN 'numeric' THEN '%I <> ''NaN'''
               WHEN 'bigint' THEN '%I BETWEEN 0 AND 4294967295'
               ELSE '%I BETWEEN ''1970-01-01 00:00Z'' AND ''9999-01-01 00:00Z''' END, c.column_name),
             ' AND ' ORDER BY c.ordinal_position) AS sane
      FROM information_schema.columns c
      JOIN information_schema.tables b USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE'
       AND c.table_name <> 'schema_migrations'
       AND (c.data_type IN ('numeric','timestamp with time zone')
            -- (Ledgers are numbered with 32 bits.)
            OR (c.data_type = 'bigint' AND c.column_name LIKE '%ledger%'))
     GROUP BY c.table_name
  LOOP
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s)', t.name, t.name || '_sane', t.sane);
  END LOOP;
END $$;
ALTER TABLE chain_events
  ADD CONSTRAINT chain_events_id CHECK (to_muxed_id BETWEEN 0 AND 18446744073709551615),
  ADD CONSTRAINT chain_events_nonces CHECK (spent_nonces IS NULL OR (
    COALESCE(array_ndims(spent_nonces), 1) = 1 AND COALESCE(array_lower(spent_nonces, 1), 1) = 1
    AND array_position(spent_nonces, NULL) IS NULL));
-- (It has no digits that could run out.)
ALTER TABLE ingest_cursor ADD CONSTRAINT ingest_cursor_slack CHECK (slack BETWEEN -1000000 AND 100);
-- One without a route stands for all of them, and is from before there were routes.
ALTER TABLE idempotency_keys
  ADD CONSTRAINT idempotency_keys_route CHECK (route <> '') NOT VALID;

-- Which payout it was, whatever its event was booked as.
CREATE INDEX chain_events_spent ON chain_events USING gin (spent_nonces) WHERE status = 'unexpected';
CREATE INDEX chain_events_void ON chain_events (tenant_id, id) WHERE status = 'void';

-- ---------------------------------------------------------------- signatures

-- How it was found that one is over is not for whoever signs to say. (All of them have expired,
-- or the payout would not be confirmed.)
CREATE UNIQUE INDEX withdrawal_attempts_landed ON withdrawal_attempts (withdrawal_id)
  WHERE state = 'landed';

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
  -- What is signed was waiting to be, and is valid for hours at the most.
  IF TG_OP = 'INSERT' AND NEW.state = 'live'
     AND (payout.status IS DISTINCT FROM 'pending' OR NEW.signed_ledger > tip + 1000
          OR NEW.expiration_ledger > NEW.signed_ledger + 10000) THEN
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

-- A payout that was made has one signature, which is over.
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
  IF (SELECT count(*) FILTER (WHERE a.state = 'landed') <> 1
          OR count(*) FILTER (WHERE a.state = 'live') <> 0
        FROM (SELECT state FROM withdrawal_attempts WHERE withdrawal_id = NEW.id OFFSET 0) a) THEN
    RAISE EXCEPTION 'withdrawal % has a signature out', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------- payouts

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
  IF NEW.status = 'failed' AND session_user = 'muxledger_withdrawals'
     AND NOT EXISTS (SELECT 1 FROM chain_events
                      WHERE tenant_id = NEW.tenant_id AND status = 'unexpected'
                        AND spent_nonces @> ARRAY[NEW.nonce])
     AND NOT (lineage_is_known() AND EXISTS (
           SELECT 1 FROM ingest_cursor c
            WHERE c.tenant_id = NEW.tenant_id AND c.stream = 'main'
              AND (c.behind_ledger IS NULL OR c.ledger_seq >= c.behind_ledger)
              AND books_proven(NEW.tenant_id, NEW.asset_id, c.ledger_seq - 400))) THEN
    RAISE EXCEPTION 'withdrawal % may have been made', NEW.id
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

-- ---------------------------------------------------------------- losses

-- What suspense has borne, and nobody else so far: what was spent of a deposit that was undone,
-- money that left and was no payout, and a fee that had been given away when it turned out not
-- to be one. Each of them is settled by name. A balance that happens to be there, such as what
-- the pool held when an asset was listed, does not make up for it.

-- What had been settled before there were names for that.
ALTER TABLE chain_events ADD COLUMN covered_before NUMERIC(39,0) NOT NULL DEFAULT 0
  CHECK (covered_before >= 0 AND covered_before <> 'NaN');

-- What is still missing of it. NULL if it is nothing of that kind.
CREATE OR REPLACE FUNCTION short_of(event BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT GREATEST(0, -COALESCE(sum(e.amount), 0) - c.covered_before)
    FROM chain_events c
    LEFT JOIN LATERAL (
      SELECT x.amount
        FROM (SELECT account_id, amount, reason FROM ledger_entries
               WHERE ref_type = 'chain_event' AND ref_id = event::text OFFSET 0) x
        JOIN ledger_accounts a ON a.id = x.account_id AND a.kind = 'suspense'
       WHERE x.reason IN ('outflow','void','repayment')) e ON true
   WHERE c.id = event
     AND CASE c.direction WHEN 'in' THEN c.status = 'void' AND c.customer_id IS NOT NULL
                          ELSE c.status = 'unexpected'
                               OR (c.status = 'void' AND c.withdrawal_id IS NOT NULL) END
   GROUP BY c.id, c.covered_before
$$;

-- What its customer had spent of a deposit that was undone, and has not paid back themselves,
-- whoever else has borne it.
CREATE FUNCTION spent_of(event BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT GREATEST(0, -COALESCE(sum(e.amount), 0) - c.covered_before)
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
   GROUP BY c.id, c.covered_before
$$;

-- What the customer of an account had spent of deposits that were undone, and nobody has paid back.
CREATE OR REPLACE FUNCTION owed(account UUID) RETURNS NUMERIC LANGUAGE sql STABLE
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT COALESCE(sum(short_of(c.id)), 0)
    FROM ledger_accounts a
    JOIN chain_events c ON c.customer_id = a.customer_id AND c.asset_id = a.asset_id
                       AND c.status = 'void' AND c.direction = 'in'
   WHERE a.id = account
$$;

CREATE FUNCTION losses(tenant UUID) RETURNS TABLE (event BIGINT, asset UUID, short NUMERIC)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT l.id, l.asset_id, l.short
    FROM (SELECT c.id, c.asset_id, short_of(c.id) AS short
            FROM (SELECT id, asset_id FROM chain_events
                   WHERE tenant_id = tenant AND status = 'void'
                  UNION ALL
                  SELECT id, asset_id FROM chain_events
                   WHERE tenant_id = tenant AND status = 'unexpected') c) l
   WHERE l.short > 0
$$;

-- Assets of which more was promised to customers than there is.
CREATE OR REPLACE FUNCTION shortfalls(tenant UUID)
RETURNS TABLE (code TEXT, contract TEXT, short NUMERIC)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
  SELECT s.code, s.contract_c, q.short
    FROM assets s
    LEFT JOIN (SELECT asset, sum(short) AS lost FROM losses(tenant) GROUP BY asset) l ON l.asset = s.id
   CROSS JOIN LATERAL (
     SELECT COALESCE(sum(a.balance) FILTER (WHERE a.kind = 'suspense'), 0) AS suspense,
            COALESCE(sum(a.balance) FILTER (WHERE a.kind = 'fees'), 0) AS fees
       FROM ledger_accounts a
      WHERE a.tenant_id = s.tenant_id AND a.asset_id = s.id AND a.kind IN ('suspense','fees')) b
   CROSS JOIN LATERAL (
     -- What waits to be assigned belongs to whoever sent it.
     SELECT COALESCE(sum(c.amount), 0) AS waiting FROM chain_events c
      WHERE c.tenant_id = s.tenant_id AND c.asset_id = s.id AND c.direction = 'in'
        AND c.status = 'suspense') w
   CROSS JOIN LATERAL (
     SELECT GREATEST(COALESCE(l.lost, 0), w.waiting - b.suspense) + GREATEST(0, -b.fees) AS short) q
   WHERE s.tenant_id = tenant AND q.short > 0
   ORDER BY s.code, s.contract_c
$$;

-- Until now, whoever was charged was charged for nothing in particular. First for what they owed
-- themselves, then for what had been lost longest.
DO $$
DECLARE
  payer RECORD;
  lost RECORD;
  paid NUMERIC;
  part NUMERIC;
BEGIN
  CREATE TEMP TABLE charged ON COMMIT DROP AS
    SELECT p.asset_id, p.id AS account, p.customer_id, GREATEST(0, COALESCE(sum(s.amount), 0)) AS amount
      FROM audit_log l
      JOIN ledger_entries s ON s.txn_id::text = l.target AND s.reason = 'adjust'
      JOIN ledger_accounts a ON a.id = s.account_id AND a.kind = 'suspense'
      JOIN ledger_entries o ON o.txn_id = s.txn_id AND o.account_id <> s.account_id
      JOIN ledger_accounts p ON p.id = o.account_id
     WHERE l.action = 'ledger.adjusted'
     GROUP BY p.id;
  -- (Payouts that were cancelled took it back as well.)
  INSERT INTO charged
    SELECT a.asset_id, a.id, a.customer_id, sum(e.amount)
      FROM withdrawals w
      JOIN ledger_accounts a ON a.id = w.account_id
      JOIN ledger_entries e ON e.ref_type = 'withdrawal' AND e.ref_id = w.id::text
                           AND e.reason = 'void' AND e.amount > 0
     WHERE w.unfunded > 0
     GROUP BY a.id;
  FOR payer IN SELECT account, asset_id, customer_id, sum(amount) AS amount FROM charged
                WHERE customer_id IS NOT NULL GROUP BY 1, 2, 3
  LOOP
    paid := payer.amount;
    FOR lost IN SELECT c.id, short_of(c.id) AS short FROM chain_events c
                 WHERE c.customer_id = payer.customer_id AND c.asset_id = payer.asset_id
                   AND c.status = 'void' AND c.direction = 'in' ORDER BY c.id
    LOOP
      part := LEAST(paid, lost.short);
      CONTINUE WHEN part IS NULL OR part <= 0;
      UPDATE chain_events SET covered_before = covered_before + part WHERE id = lost.id;
      paid := paid - part;
    END LOOP;
    UPDATE charged SET amount = 0 WHERE account = payer.account;
    INSERT INTO charged VALUES (payer.asset_id, payer.account, payer.customer_id, paid);
  END LOOP;
  FOR payer IN SELECT asset_id, sum(amount) AS amount FROM charged GROUP BY 1 HAVING sum(amount) > 0
  LOOP
    paid := payer.amount;
    FOR lost IN SELECT c.id, short_of(c.id) AS short FROM chain_events c
                 WHERE c.asset_id = payer.asset_id AND c.status IN ('void','unexpected') ORDER BY c.id
    LOOP
      part := LEAST(paid, lost.short);
      CONTINUE WHEN part IS NULL OR part <= 0;
      UPDATE chain_events SET covered_before = covered_before + part WHERE id = lost.id;
      paid := paid - part;
    END LOOP;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- events

CREATE OR REPLACE FUNCTION chain_event_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.event_id, NEW.direction, NEW.event_type, NEW.ledger_seq,
      NEW.tx_hash, NEW.op_index, NEW.event_index, NEW.token_c, NEW.asset_id, NEW.from_addr,
      NEW.to_addr, NEW.amount, NEW.to_muxed_id, NEW.withdrawal_id, NEW.spent_nonces,
      NEW.covered_before)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.event_id, OLD.direction, OLD.event_type, OLD.ledger_seq,
      OLD.tx_hash, OLD.op_index, OLD.event_index, OLD.token_c, OLD.asset_id, OLD.from_addr,
      OLD.to_addr, OLD.amount, OLD.to_muxed_id, OLD.withdrawal_id, OLD.spent_nonces,
      OLD.covered_before) THEN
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
  IF NEW.covered_before <> 0 THEN
    RAISE EXCEPTION 'nothing of event % was settled before', NEW.event_id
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
         -- Nobody's, or nobody's who can have it at the moment.
         AND NOT (asset.enabled AND EXISTS (
               SELECT 1 FROM customers
                WHERE tenant_id = NEW.tenant_id AND muxed_id = NEW.to_muxed_id AND status = 'active'))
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

-- ---------------------------------------------------------------- entries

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

-- ---------------------------------------------------------------- what services may say

-- Reading goes forward, and where it is says how far it is.
CREATE OR REPLACE FUNCTION ingest_cursor_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  tip BIGINT;
BEGIN
  IF (NEW.tenant_id, NEW.stream) IS DISTINCT FROM (OLD.tenant_id, OLD.stream) THEN
    RAISE EXCEPTION 'cursors cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF session_user <> 'muxledger_ingestor' THEN
    RETURN NEW;
  END IF;
  NEW.behind_ledger := GREATEST(OLD.behind_ledger, NEW.behind_ledger);
  IF NEW.advanced_at > now() THEN
    NEW.advanced_at := now();
  END IF;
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

-- Nothing is found, good or bad, about ledgers that were not read.
CREATE OR REPLACE FUNCTION books_proof_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
DECLARE
  reached BIGINT;
BEGIN
  SELECT ledger_seq INTO reached FROM ingest_cursor
   WHERE tenant_id = NEW.tenant_id AND stream = 'main';
  IF session_user = 'muxledger_reconciler'
     AND ((TG_OP = 'INSERT' AND GREATEST(NEW.ledger_seq, NEW.refuted_ledger) > reached)
          OR (TG_OP = 'UPDATE' AND ((NEW.ledger_seq > OLD.ledger_seq AND NEW.ledger_seq > reached)
            OR (NEW.refuted_ledger > OLD.refuted_ledger AND NEW.refuted_ledger > reached)))) THEN
    RAISE EXCEPTION 'ledgers after % were not read', reached
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.asset_id) IS DISTINCT FROM (OLD.tenant_id, OLD.asset_id) THEN
    RAISE EXCEPTION 'proofs cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.ledger_seq < OLD.ledger_seq OR NEW.refuted_ledger < OLD.refuted_ledger THEN
    IF session_user = 'muxledger_reconciler'
       OR (NEW.ledger_seq, NEW.refuted_ledger)
          IS DISTINCT FROM (LEAST(OLD.ledger_seq, reached), LEAST(OLD.refuted_ledger, reached)) THEN
      RAISE EXCEPTION 'proofs only move forward' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER books_proof_guard ON books_proofs;
CREATE TRIGGER books_proof_guard BEFORE INSERT OR UPDATE ON books_proofs
  FOR EACH ROW EXECUTE FUNCTION books_proof_guard();

CREATE FUNCTION event_audit_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  IF session_user = 'muxledger_reconciler' AND NEW.ledger_seq > OLD.ledger_seq
     AND NEW.ledger_seq > (SELECT ledger_seq FROM ingest_cursor
                            WHERE tenant_id = NEW.tenant_id AND stream = 'main') THEN
    RAISE EXCEPTION 'ledger % was not read', NEW.ledger_seq
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER event_audit_guard BEFORE UPDATE ON event_audits
  FOR EACH ROW EXECUTE FUNCTION event_audit_guard();

-- One at a time, or somebody uses up all that there are.
CREATE OR REPLACE FUNCTION deposit_id_counter_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.next < OLD.next OR NEW.tenant_id <> OLD.tenant_id
     OR (session_user = 'muxledger_api' AND NEW.next > OLD.next + 1) THEN
    RAISE EXCEPTION 'deposit IDs only move forward' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- What is reported about something has a name that follows from it, so that nobody can take it
-- for something else.
ALTER TABLE outbox ADD COLUMN subject TEXT;
CREATE FUNCTION event_name(tenant UUID, type TEXT, subject TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT 'evt_' || string_agg(
           substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', (get_byte(h.digest, i) & 31) + 1, 1), '' ORDER BY i)
    FROM (SELECT sha256(convert_to(tenant::text, 'UTF8') || '\x00'::bytea
                        || convert_to(type, 'UTF8') || '\x00'::bytea
                        || convert_to(subject, 'UTF8')) AS digest) h,
         generate_series(0, 25) i
$$;
CREATE OR REPLACE FUNCTION outbox_sender() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT (CASE session_user
       WHEN 'muxledger_api' THEN NEW.event_type = 'deposit.credited'
       WHEN 'muxledger_ingestor' THEN NEW.event_type IN
         ('deposit.credited','deposit.suspense','withdrawal.confirmed','outflow.unexpected')
       WHEN 'muxledger_withdrawals' THEN NEW.event_type IN
         ('withdrawal.failed','outflow.unexpected')
       WHEN 'muxledger_reconciler' THEN NEW.event_type = 'reconciliation.mismatch'
       WHEN 'muxledger_webhooks' THEN false
       ELSE true
     END) THEN
    RAISE EXCEPTION '% cannot be reported from here', NEW.event_type
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.subject IS NOT NULL OR NEW.event_id IS NULL
     OR session_user IN ('muxledger_api','muxledger_ingestor','muxledger_withdrawals',
                         'muxledger_reconciler') THEN
    NEW.event_id := event_name(NEW.tenant_id, NEW.event_type,
                               COALESCE(NEW.subject, gen_random_uuid()::text));
  END IF;
  RETURN NEW;
END $$;

-- Whoever stops payouts has a reason of their own, also if it is the same one. (Services say the
-- same again and again.)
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

REVOKE ALL ON FUNCTION spent_of(BIGINT), event_audit_guard() FROM PUBLIC;
