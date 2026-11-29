-- MuxLedger schema.
--
-- The money invariants live here, in the database, not only in application code:
--
--   * every ledger transaction sums to zero per asset        (deferred constraint trigger)
--   * ledger entries can be added but never changed          (append-only trigger)
--   * account balances only move through ledger entries      (guard trigger)
--   * holds only move through withdrawal state changes       (guard trigger)
--   * a customer's available balance is never negative       (check constraint)
--   * one chain event moves the ledger at most once          (unique constraint)
--   * a withdrawal has at most one live signed authorization (partial unique index)
--
-- Amounts are i128 on-chain, hence NUMERIC(39,0). Muxed IDs are u64, which does not
-- fit a signed BIGINT, hence NUMERIC(20,0).

-- Pins this database to one network, so that it can never be pointed at another one
-- by a configuration mistake.
CREATE TABLE deployment (
  singleton           BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  network_passphrase  TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- tenants

CREATE TABLE tenants (
  id                         UUID PRIMARY KEY,
  name                       TEXT NOT NULL,
  account_c                  TEXT NOT NULL UNIQUE,        -- pooled smart account C...
  operator_key_ref           TEXT,                        -- where the operator key lives; never the key
  next_muxed_id              NUMERIC(20,0) NOT NULL DEFAULT 1
                               CHECK (next_muxed_id BETWEEN 1 AND 18446744073709551616),
  webhook_url                TEXT,
  webhook_secret             BYTEA,                       -- sealed (AES-256-GCM)
  webhook_secret_prev        BYTEA,                       -- still signs during rotation
  webhook_secret_prev_until  TIMESTAMPTZ,
  pause_on_alert             BOOLEAN NOT NULL DEFAULT true,
  withdrawals_paused_at      TIMESTAMPTZ,
  withdrawals_paused_reason  TEXT,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((withdrawals_paused_at IS NULL) = (withdrawals_paused_reason IS NULL))
);

CREATE TABLE api_keys (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  name          TEXT NOT NULL,
  prefix        TEXT NOT NULL,                            -- shown in listings
  hash          BYTEA NOT NULL UNIQUE,                    -- SHA-256 of the key
  scopes        TEXT[] NOT NULL
                  CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['read','write','withdraw']),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);
CREATE INDEX api_keys_tenant ON api_keys (tenant_id);

CREATE TABLE customers (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  external_ref  TEXT NOT NULL,                            -- the business's own user id
  muxed_id      NUMERIC(20,0) NOT NULL CHECK (muxed_id BETWEEN 1 AND 18446744073709551615),
  address_w     TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_ref),
  UNIQUE (tenant_id, muxed_id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE assets (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  contract_c      TEXT NOT NULL,                          -- Stellar Asset Contract
  code            TEXT NOT NULL,
  issuer          TEXT,                                   -- NULL for the native asset
  decimals        INT NOT NULL CHECK (decimals BETWEEN 0 AND 38),
  enabled         BOOLEAN NOT NULL DEFAULT true,
  -- The pool's balance at this ledger was booked as an opening balance. Events up to
  -- and including it are already part of that balance and must not be booked again.
  opening_ledger  BIGINT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, contract_c),
  UNIQUE (tenant_id, id)
);

-- ---------------------------------------------------------------- ledger

-- One per (customer, asset) plus system accounts. Sign convention: what the business
-- owes is positive. `world` mirrors the chain, so its balance is minus what the pool
-- holds on-chain.
CREATE TABLE ledger_accounts (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  asset_id     UUID NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('customer','suspense','fees','world')),
  customer_id  UUID,
  balance      NUMERIC(39,0) NOT NULL DEFAULT 0,          -- cache; the entries are the truth
  held         NUMERIC(39,0) NOT NULL DEFAULT 0,          -- cache; open withdrawals are the truth
  -- NULLS NOT DISTINCT matters: without it two `world` accounts could exist, because
  -- their customer_id is NULL.
  UNIQUE NULLS NOT DISTINCT (tenant_id, asset_id, kind, customer_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  CHECK ((kind = 'customer') = (customer_id IS NOT NULL)),
  CHECK (held >= 0),
  CHECK (kind = 'customer' OR held = 0),
  CONSTRAINT available_not_negative CHECK (kind <> 'customer' OR balance - held >= 0)
);
CREATE INDEX ledger_accounts_customer ON ledger_accounts (customer_id) WHERE customer_id IS NOT NULL;

CREATE TABLE ledger_entries (
  id             BIGSERIAL PRIMARY KEY,
  tenant_id      UUID NOT NULL,
  txn_id         UUID NOT NULL,                           -- groups the legs
  account_id     UUID NOT NULL,
  amount         NUMERIC(39,0) NOT NULL CHECK (amount <> 0), -- signed; legs sum to zero
  balance_after  NUMERIC(39,0) NOT NULL,
  reason         TEXT NOT NULL CHECK (reason IN
                   ('deposit','withdrawal','transfer','fee','assignment','outflow','opening','adjust')),
  ref_type       TEXT,
  ref_id         TEXT,
  ledger_seq     BIGINT,                                  -- for movements on the chain
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, account_id) REFERENCES ledger_accounts (tenant_id, id)
);
CREATE INDEX ledger_entries_account ON ledger_entries (account_id, id DESC);
CREATE INDEX ledger_entries_txn ON ledger_entries (txn_id);
CREATE INDEX ledger_entries_ref ON ledger_entries (ref_type, ref_id);
CREATE INDEX ledger_entries_seq ON ledger_entries (account_id, ledger_seq) WHERE ledger_seq IS NOT NULL;

-- Applies an entry to the cached balance. Doing it here means a balance cannot drift
-- from its entries, whatever the application does.
CREATE FUNCTION ledger_entry_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ledger_accounts
     SET balance = balance + NEW.amount
   WHERE id = NEW.account_id AND tenant_id = NEW.tenant_id
  RETURNING balance INTO NEW.balance_after;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger account % does not belong to tenant %', NEW.account_id, NEW.tenant_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_entry_apply BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_apply();

-- Checked at commit, once all legs are in.
CREATE FUNCTION ledger_txn_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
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
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_txn_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_txn_balanced();

CREATE FUNCTION append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- Balances and holds may only be moved by the triggers that derive them
-- (pg_trigger_depth() counts this trigger as one level).
CREATE FUNCTION ledger_account_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.balance <> 0 OR NEW.held <> 0 THEN
      RAISE EXCEPTION 'ledger accounts start empty' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.balance <> OLD.balance OR NEW.held <> OLD.held) AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'balances and holds cannot be set directly'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.tenant_id, NEW.asset_id, NEW.kind, NEW.customer_id)
       IS DISTINCT FROM (OLD.tenant_id, OLD.asset_id, OLD.kind, OLD.customer_id) THEN
    RAISE EXCEPTION 'ledger accounts cannot be reassigned' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_account_guard BEFORE INSERT OR UPDATE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_account_guard();

-- ---------------------------------------------------------------- chain

CREATE TABLE ingest_cursor (
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  stream         TEXT NOT NULL CHECK (stream IN ('main','unlisted')),
  cursor         TEXT NOT NULL,
  ledger_seq     BIGINT NOT NULL,                         -- fully processed up to here
  latest_ledger  BIGINT,                                  -- chain tip at the last poll
  polled_at      TIMESTAMPTZ,
  error          TEXT,
  PRIMARY KEY (tenant_id, stream)
);

CREATE TABLE chain_events (
  id             BIGSERIAL PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  event_id       TEXT NOT NULL,                           -- RPC event ID, sortable
  -- A transfer from the pool to itself is one event that is both.
  direction      TEXT NOT NULL CHECK (direction IN ('in','out')),
  event_type     TEXT NOT NULL CHECK (event_type IN ('transfer','mint','burn','clawback')),
  ledger_seq     BIGINT NOT NULL,
  tx_hash        TEXT NOT NULL,
  op_index       INT NOT NULL,
  event_index    INT NOT NULL,
  token_c        TEXT NOT NULL,
  asset_id       UUID,
  from_addr      TEXT,
  to_addr        TEXT,
  amount         NUMERIC(39,0) NOT NULL,
  to_muxed_id    NUMERIC(20,0),
  closed_at      TIMESTAMPTZ NOT NULL,
  -- in:  credited | suspense | ignored     out: settled | unexpected | ignored
  status         TEXT NOT NULL CHECK (status IN ('credited','suspense','ignored','settled','unexpected')),
  detail         TEXT,                                    -- why, for anything but the happy path
  customer_id    UUID,
  withdrawal_id  UUID,
  resolved_at    TIMESTAMPTZ,                             -- when a suspense item was assigned
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Idempotency. Per tenant, because one event can pay from one tenant's pool to
  -- another's and must then be booked in both.
  UNIQUE (tenant_id, tx_hash, op_index, event_index, direction),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);
CREATE INDEX chain_events_suspense ON chain_events (tenant_id, id) WHERE status = 'suspense';
CREATE INDEX chain_events_order ON chain_events (tenant_id, event_id);

-- Incoming token events from contracts that are not on the allow-list. Anyone can emit
-- those for free by the thousand, so they are counted per token, not stored one by one.
CREATE TABLE unlisted_tokens (
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  token_c        TEXT NOT NULL,
  asset          TEXT,                                    -- as claimed by the event
  events         BIGINT NOT NULL,
  first_ledger   BIGINT NOT NULL,
  last_ledger    BIGINT NOT NULL,
  last_event_id  TEXT NOT NULL,
  last_tx_hash   TEXT NOT NULL,
  last_from      TEXT,
  last_amount    NUMERIC(39,0),
  last_muxed_id  NUMERIC(20,0),
  seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, token_c)
);

-- ---------------------------------------------------------------- money movement

CREATE TABLE transfers (
  id                UUID PRIMARY KEY,                     -- also the ledger txn_id
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  asset_id          UUID NOT NULL,
  from_customer_id  UUID,                                 -- NULL: collected fees
  to_customer_id    UUID NOT NULL,
  amount            NUMERIC(39,0) NOT NULL CHECK (amount > 0),
  memo              TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id),
  FOREIGN KEY (tenant_id, from_customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, to_customer_id) REFERENCES customers (tenant_id, id),
  CHECK (from_customer_id IS DISTINCT FROM to_customer_id)
);
CREATE INDEX transfers_tenant ON transfers (tenant_id, created_at DESC);

CREATE TABLE withdrawals (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  customer_id       UUID NOT NULL,
  asset_id          UUID NOT NULL,
  account_id        UUID NOT NULL,                        -- the ledger account debited
  destination       TEXT NOT NULL,                        -- G, M, C or W
  destination_base  TEXT NOT NULL,                        -- G or C
  amount            NUMERIC(39,0) NOT NULL CHECK (amount > 0),
  fee               NUMERIC(39,0) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  idem_key          TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('pending','submitted','confirmed','failed')),
  tx_hash           TEXT,                                 -- of the transaction that paid
  settled_ledger    BIGINT,
  error_code        TEXT,
  error             TEXT,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idem_key),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES ledger_accounts (tenant_id, id),
  CHECK ((status = 'confirmed') = (settled_ledger IS NOT NULL)),
  CHECK ((status = 'failed') = (error_code IS NOT NULL))
);
CREATE INDEX withdrawals_open ON withdrawals (next_attempt_at) WHERE status IN ('pending','submitted');
CREATE INDEX withdrawals_tenant ON withdrawals (tenant_id, created_at DESC);
CREATE INDEX withdrawals_customer ON withdrawals (customer_id, created_at DESC);

-- Derives the hold from the withdrawal's state, and makes final states final.
CREATE FUNCTION withdrawal_hold() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was_open BOOLEAN := TG_OP = 'UPDATE' AND OLD.status IN ('pending','submitted');
  is_open  BOOLEAN := NEW.status IN ('pending','submitted');
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'withdrawals start pending' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT was_open AND NEW.status <> OLD.status THEN
      RAISE EXCEPTION 'withdrawal % is already %', OLD.id, OLD.status
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF (NEW.amount, NEW.fee, NEW.account_id, NEW.destination, NEW.asset_id, NEW.customer_id)
         IS DISTINCT FROM
       (OLD.amount, OLD.fee, OLD.account_id, OLD.destination, OLD.asset_id, OLD.customer_id) THEN
      RAISE EXCEPTION 'withdrawal terms cannot change' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.updated_at := now();
  END IF;
  IF is_open AND NOT was_open THEN
    UPDATE ledger_accounts SET held = held + NEW.amount + NEW.fee WHERE id = NEW.account_id;
  ELSIF was_open AND NOT is_open THEN
    UPDATE ledger_accounts SET held = held - NEW.amount - NEW.fee WHERE id = NEW.account_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_hold BEFORE INSERT OR UPDATE ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawal_hold();

CREATE FUNCTION withdrawal_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'withdrawals cannot be deleted' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER withdrawal_keep BEFORE DELETE OR TRUNCATE ON withdrawals
  FOR EACH STATEMENT EXECUTE FUNCTION withdrawal_keep();

-- A signed on-chain authorization. From the moment a row exists the signature must be
-- assumed to be public, so the row is written before the signature leaves the process.
CREATE TABLE withdrawal_attempts (
  id                 UUID PRIMARY KEY,
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  withdrawal_id      UUID NOT NULL REFERENCES withdrawals(id),
  nonce              BIGINT NOT NULL,                     -- i64, spent on-chain exactly once
  expiration_ledger  BIGINT NOT NULL,                     -- unusable after this ledger
  func_xdr           TEXT NOT NULL,
  auth_xdr           TEXT NOT NULL,                       -- signed entry; safe to resubmit
  -- live: may still land. landed: it did. dead: expired without landing, provably never will.
  state              TEXT NOT NULL CHECK (state IN ('live','landed','dead')),
  submissions        INT NOT NULL DEFAULT 0,
  -- False while every try ended in "unavailable": the submitter never took it.
  handed_over        BOOLEAN NOT NULL DEFAULT false,
  submitted_at       TIMESTAMPTZ,
  tx_hash            TEXT,                                -- last transaction sent, if known
  reference          TEXT,                                -- relayer transaction ID
  outcome            TEXT,
  error              TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at          TIMESTAMPTZ,
  UNIQUE (tenant_id, nonce)
);
CREATE UNIQUE INDEX withdrawal_attempts_one_live ON withdrawal_attempts (withdrawal_id) WHERE state = 'live';
CREATE INDEX withdrawal_attempts_withdrawal ON withdrawal_attempts (withdrawal_id);

-- ---------------------------------------------------------------- integration

CREATE TABLE outbox (
  id            BIGSERIAL PRIMARY KEY,
  event_id      TEXT NOT NULL UNIQUE,                     -- evt_..., receivers dedupe on it
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  event_type    TEXT NOT NULL,
  payload       JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts      INT NOT NULL DEFAULT 0,
  next_try_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  first_try_at  TIMESTAMPTZ,
  lease_until   TIMESTAMPTZ,
  delivered_at  TIMESTAMPTZ,
  failed_at     TIMESTAMPTZ,                              -- gave up after the retry window
  last_status   INT,
  last_error    TEXT
);
CREATE INDEX outbox_due ON outbox (tenant_id, next_try_at, id) WHERE delivered_at IS NULL AND failed_at IS NULL;
CREATE INDEX outbox_leased ON outbox (tenant_id) WHERE lease_until IS NOT NULL;
CREATE INDEX outbox_tenant ON outbox (tenant_id, id DESC);

CREATE TABLE idempotency_keys (
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  key              TEXT NOT NULL,
  request_hash     BYTEA NOT NULL,
  response_status  INT NOT NULL,
  response_body    JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE reconciliations (
  id            BIGSERIAL PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  asset_id      UUID NOT NULL,
  ledger_seq    BIGINT NOT NULL,                          -- both sides are as of this ledger
  on_chain      NUMERIC(39,0) NOT NULL,
  ledger_total  NUMERIC(39,0) NOT NULL,
  difference    NUMERIC(40,0) GENERATED ALWAYS AS (on_chain - ledger_total) STORED,
  status        TEXT NOT NULL CHECK (status IN ('ok','mismatch')),
  detail        JSONB NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id)
);
CREATE INDEX reconciliations_latest ON reconciliations (tenant_id, asset_id, id DESC);

CREATE TABLE audit_log (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target      TEXT,
  detail      JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant ON audit_log (tenant_id, id DESC);
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
