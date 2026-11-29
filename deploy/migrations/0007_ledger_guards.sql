-- What only code kept, the database keeps.

-- ---------------------------------------------------------------- entries

-- Balances used to move in a trigger that also runs for a row that is then not inserted
-- (ON CONFLICT DO NOTHING). Now the row is prepared before and applied after.
--
-- Entries of an account form a chain of hashes. Whoever changes or removes one, with the
-- triggers switched off, has to rewrite everything after it, and the head of the chain
-- with it. `muxledger verify` checks the chain, and prints a digest of all heads to keep
-- somewhere else.
ALTER TABLE ledger_accounts ADD COLUMN head BYTEA NOT NULL DEFAULT '\x';
ALTER TABLE ledger_entries ADD COLUMN hash BYTEA;

ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_reason_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_reason_check CHECK (reason IN
  ('deposit','withdrawal','transfer','fee','assignment','outflow','opening','adjust','void'));

CREATE FUNCTION ledger_entry_hash(previous BYTEA, e ledger_entries) RETURNS BYTEA
LANGUAGE sql IMMUTABLE AS $$
  SELECT sha256(previous || convert_to(concat_ws('|', e.id, e.tenant_id, e.txn_id, e.account_id,
    e.amount, e.balance_after, e.reason, COALESCE(e.ref_type, ''), COALESCE(e.ref_id, ''),
    COALESCE(e.ledger_seq, -1), extract(epoch FROM e.created_at), COALESCE(e.note, '')), 'UTF8'))
$$;

CREATE OR REPLACE FUNCTION ledger_entry_apply() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- Numbered while the account is locked, so that entries are in the order of balances.
  NEW.id := nextval('ledger_entries_id_seq');
  NEW.balance_after := account.balance + NEW.amount;
  NEW.hash := ledger_entry_hash(account.head, NEW);
  RETURN NEW;
END $$;

CREATE FUNCTION ledger_entry_applied() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  now_at NUMERIC(39,0);
BEGIN
  UPDATE ledger_accounts SET balance = balance + NEW.amount, head = NEW.hash
   WHERE id = NEW.account_id RETURNING balance INTO now_at;
  IF now_at IS DISTINCT FROM NEW.balance_after THEN
    RAISE EXCEPTION 'entries of one account are inserted one at a time'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER ledger_entry_applied AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_applied();

-- Entries from before get their place in the chain.
ALTER TABLE ledger_entries DISABLE TRIGGER ledger_entries_append_only;
DO $$
DECLARE
  e ledger_entries;
  account UUID;
  head BYTEA;
BEGIN
  FOR e IN SELECT * FROM ledger_entries ORDER BY account_id, id LOOP
    IF account IS DISTINCT FROM e.account_id THEN
      head := '\x';
      account := e.account_id;
    END IF;
    head := ledger_entry_hash(head, e);
    UPDATE ledger_entries SET hash = head WHERE id = e.id;
  END LOOP;
END $$;
UPDATE ledger_accounts a SET head = last.hash
  FROM (SELECT DISTINCT ON (account_id) account_id, hash
          FROM ledger_entries ORDER BY account_id, id DESC) last
 WHERE a.id = last.account_id;
ALTER TABLE ledger_entries ENABLE TRIGGER ledger_entries_append_only;
ALTER TABLE ledger_entries
  ALTER COLUMN hash SET NOT NULL,
  ALTER COLUMN id DROP DEFAULT;                           -- the trigger decides

CREATE OR REPLACE FUNCTION ledger_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- withdrawals

-- The account that is debited is the customer's own, of that asset.
ALTER TABLE ledger_accounts ADD UNIQUE (tenant_id, id, asset_id, customer_id);
ALTER TABLE withdrawals ADD FOREIGN KEY (tenant_id, account_id, asset_id, customer_id)
  REFERENCES ledger_accounts (tenant_id, id, asset_id, customer_id);

-- Before: what may happen to a withdrawal, and when.
CREATE OR REPLACE FUNCTION withdrawal_hold() RETURNS trigger LANGUAGE plpgsql AS $$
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

-- After: the hold that follows from its state.
CREATE FUNCTION withdrawal_held() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was_open BOOLEAN := TG_OP = 'UPDATE' AND OLD.status IN ('pending','submitted');
  is_open  BOOLEAN := NEW.status IN ('pending','submitted');
BEGIN
  IF is_open AND NOT was_open THEN
    UPDATE ledger_accounts SET held = held + NEW.amount + NEW.fee WHERE id = NEW.account_id;
  ELSIF was_open AND NOT is_open THEN
    UPDATE ledger_accounts SET held = held - NEW.amount - NEW.fee WHERE id = NEW.account_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER withdrawal_held AFTER INSERT OR UPDATE ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawal_held();

CREATE FUNCTION withdrawal_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.withdrawal_id, NEW.nonce, NEW.signed_ledger,
      NEW.expiration_ledger, NEW.func_xdr, NEW.auth_xdr)
       IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.withdrawal_id, OLD.nonce, OLD.signed_ledger,
      OLD.expiration_ledger, OLD.func_xdr, OLD.auth_xdr) THEN
    RAISE EXCEPTION 'a signature cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.state <> OLD.state AND OLD.state <> 'live' THEN
    RAISE EXCEPTION 'attempt % is already %', OLD.id, OLD.state
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_attempt_guard BEFORE UPDATE ON withdrawal_attempts
  FOR EACH ROW EXECUTE FUNCTION withdrawal_attempt_guard();

-- ---------------------------------------------------------------- events

ALTER TABLE chain_events DROP CONSTRAINT chain_events_status_check;
ALTER TABLE chain_events ADD CONSTRAINT chain_events_status_check CHECK (status IN
  ('credited','suspense','ignored','settled','unexpected','void'));
-- An event is booked once, by its position and by its name. One that was voided does not
-- stand in the way of what really happened there.
DO $$
DECLARE
  c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'chain_events'::regclass AND contype = 'u' LOOP
    EXECUTE format('ALTER TABLE chain_events DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
CREATE UNIQUE INDEX chain_events_position
  ON chain_events (tenant_id, tx_hash, op_index, event_index, direction) WHERE status <> 'void';
CREATE UNIQUE INDEX chain_events_name
  ON chain_events (tenant_id, event_id, direction) WHERE status <> 'void';
DROP INDEX chain_events_order;
CREATE INDEX chain_events_order ON chain_events (tenant_id, event_id);

-- An event stays what it was. A deposit can be assigned once, and an event that turned out
-- never to have happened can be voided once.
CREATE FUNCTION chain_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
     AND NOT (OLD.status = 'suspense' AND NEW.status = 'credited' AND NEW.customer_id IS NOT NULL)
     AND NOT (OLD.status IN ('credited','suspense','settled','unexpected')
              AND NEW.status = 'void' AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id)
  THEN
    RAISE EXCEPTION 'chain event % is %, and stays so', OLD.id, OLD.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chain_event_guard BEFORE UPDATE ON chain_events
  FOR EACH ROW EXECUTE FUNCTION chain_event_guard();

-- ---------------------------------------------------------------- identities

CREATE FUNCTION identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  -- Everything about the row but the columns that may change.
  before JSONB := to_jsonb(OLD) - TG_ARGV;
  after  JSONB := to_jsonb(NEW) - TG_ARGV;
BEGIN
  IF before IS DISTINCT FROM after THEN
    RAISE EXCEPTION '% cannot be changed like that', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customers_identity BEFORE UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION identity_guard('status');
CREATE TRIGGER assets_identity BEFORE UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION identity_guard('enabled');
CREATE TRIGGER tenants_identity BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION identity_guard('name', 'operator_key_ref', 'webhook_url',
    'webhook_secret', 'webhook_secret_prev', 'webhook_secret_prev_until', 'pause_on_alert',
    'withdrawals_paused_at', 'withdrawals_paused_reason');
CREATE TRIGGER transfers_identity BEFORE UPDATE ON transfers
  FOR EACH ROW EXECUTE FUNCTION identity_guard();
CREATE TRIGGER idempotency_keys_identity BEFORE UPDATE ON idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION identity_guard();

-- Nothing that says where money came from, or that something was done, is ever deleted.
CREATE FUNCTION keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rows of % cannot be deleted', TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END $$;
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants','customers','assets','ledger_accounts','chain_events',
                           'withdrawal_attempts','transfers','idempotency_keys','books_proofs',
                           'deposit_id_counters','ingest_cursor','api_keys'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE OR TRUNCATE ON %I
                    FOR EACH STATEMENT EXECUTE FUNCTION keep()', t || '_keep', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- indexes

CREATE INDEX withdrawals_due ON withdrawals (tenant_id, next_attempt_at, id)
  WHERE status IN ('pending','submitted');
DROP INDEX withdrawals_open;
CREATE INDEX chain_events_withdrawal ON chain_events (withdrawal_id) WHERE withdrawal_id IS NOT NULL;
CREATE INDEX chain_events_assigned ON chain_events (tenant_id, id) WHERE resolved_at IS NOT NULL;
CREATE INDEX outbox_failed ON outbox (tenant_id) WHERE failed_at IS NOT NULL;
-- For searching customers by a part of their reference. Search works without it, slowly.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX customers_search ON customers USING gin (external_ref gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'no index for customer search: %', SQLERRM;
END $$;

-- ---------------------------------------------------------------- ignored events

-- The latest events of tokens that are not listed, so that somebody who sent the wrong one
-- can be helped. Bounded, because anyone can emit as many as they like.
CREATE TABLE ignored_events (
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  event_id     TEXT NOT NULL,
  token_c      TEXT NOT NULL,
  asset        TEXT,                                      -- as claimed by the event
  ledger_seq   BIGINT NOT NULL,
  tx_hash      TEXT NOT NULL,
  from_addr    TEXT,
  amount       NUMERIC(39,0),
  to_muxed_id  NUMERIC(20,0),
  closed_at    TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, event_id)
);
CREATE INDEX ignored_events_token ON ignored_events (tenant_id, token_c, event_id DESC);
