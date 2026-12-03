-- What arrives in the accounts that customers hold, and who pays the network's fees for them.
--
-- Their money is on the chain, and only there: what is kept here is what was seen arriving, for the
-- business to be told, once. The fees of what its customers do (making accounts, adding devices,
-- payments) a business pays itself, from a fee account of its own that it funds with XLM.

CREATE TABLE account_deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  customer_account_id UUID NOT NULL,
  asset_id UUID NOT NULL,
  -- The chain event, by its ID (packages/stellar/src/event-id.ts).
  event_id TEXT NOT NULL CHECK (event_id ~ '^[0-9]{19}-[0-9]{10}$'),
  amount NUMERIC(39, 0) NOT NULL CHECK (amount > 0),
  -- Null when the issuer minted it.
  from_addr TEXT CHECK (from_addr ~ '^[GC][A-Z2-7]{55}$'),
  to_muxed_id NUMERIC(20, 0) CHECK (to_muxed_id BETWEEN 0 AND 18446744073709551615),
  tx_hash TEXT NOT NULL CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
  ledger_seq BIGINT NOT NULL CHECK (ledger_seq BETWEEN 1 AND 4294967295),
  closed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_account_id, event_id),
  FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id),
  CONSTRAINT account_deposits_sane CHECK (
    amount <> 'NaN' AND to_muxed_id <> 'NaN'
    AND closed_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
CREATE INDEX account_deposits_account ON account_deposits (customer_account_id, ledger_seq, event_id);

-- How far the watch has read the chain: one position, for every account. Empty: from now on.
CREATE TABLE account_watch (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  cursor TEXT NOT NULL CHECK (cursor = '' OR cursor ~ '^[0-9]{19}-[0-9]{10}$'),
  ledger_seq BIGINT NOT NULL CHECK (ledger_seq BETWEEN 0 AND 4294967295),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT account_watch_sane CHECK (updated_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
INSERT INTO account_watch (id, cursor, ledger_seq) VALUES (1, '', 0);

-- Told that nothing may change, 0007's guard let everything change: without arguments TG_ARGV is
-- null, and so was all that it compared. It now compares what it was meant to, for transfers,
-- idempotency keys, memberships and operator keys too, which no service may update anyway.
CREATE OR REPLACE FUNCTION identity_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  -- Everything about the row but the columns that may change.
  before JSONB := to_jsonb(OLD) - COALESCE(TG_ARGV, '{}'::text[]);
  after  JSONB := to_jsonb(NEW) - COALESCE(TG_ARGV, '{}'::text[]);
BEGIN
  IF before IS DISTINCT FROM after THEN
    RAISE EXCEPTION '% cannot be changed like that', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

-- What was seen stays as it was seen; the watch only goes forward.
CREATE TRIGGER account_deposits_identity BEFORE UPDATE ON account_deposits
  FOR EACH ROW EXECUTE FUNCTION identity_guard();
CREATE FUNCTION account_watch_forward() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.ledger_seq < OLD.ledger_seq THEN
    RAISE EXCEPTION 'the watch does not go back' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER account_watch_forward BEFORE UPDATE ON account_watch
  FOR EACH ROW EXECUTE FUNCTION account_watch_forward();
CREATE TRIGGER account_watch_identity BEFORE UPDATE ON account_watch
  FOR EACH ROW EXECUTE FUNCTION identity_guard('cursor', 'ledger_seq', 'updated_at');
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_deposits', 'account_watch'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE OR TRUNCATE ON %I
                    FOR EACH STATEMENT EXECUTE FUNCTION keep()', t || '_keep', t);
  END LOOP;
END $$;

-- What is written is short (as 0023 has it).
CREATE TRIGGER short AFTER INSERT ON account_deposits FOR EACH ROW
  WHEN (octet_length(NEW.event_id) > 200 OR octet_length(NEW.from_addr) > 200
        OR octet_length(NEW.tx_hash) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON account_deposits FOR EACH ROW
  WHEN ((NEW.event_id IS DISTINCT FROM OLD.event_id AND octet_length(NEW.event_id) > 200)
        OR (NEW.from_addr IS DISTINCT FROM OLD.from_addr AND octet_length(NEW.from_addr) > 200)
        OR (NEW.tx_hash IS DISTINCT FROM OLD.tx_hash AND octet_length(NEW.tx_hash) > 200))
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short AFTER INSERT ON account_watch FOR EACH ROW
  WHEN (octet_length(NEW.cursor) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON account_watch FOR EACH ROW
  WHEN (NEW.cursor IS DISTINCT FROM OLD.cursor AND octet_length(NEW.cursor) > 200)
  EXECUTE FUNCTION too_long();

-- A business's fee account: the signing service holds its key, sealed, and pays its customers'
-- fees with it. It has no say over anybody's money; what is on it is the business's, for fees.
CREATE TABLE fee_accounts (
  tenant_id UUID PRIMARY KEY REFERENCES tenants (id),
  public_key TEXT NOT NULL UNIQUE CHECK (public_key ~ '^G[A-Z2-7]{55}$'),
  sealed BYTEA NOT NULL CHECK (octet_length(sealed) >= 30),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fee_accounts_sane CHECK (created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
CREATE TRIGGER fee_accounts_identity BEFORE UPDATE ON fee_accounts
  FOR EACH ROW EXECUTE FUNCTION identity_guard();
CREATE TRIGGER fee_accounts_keep BEFORE DELETE OR TRUNCATE ON fee_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION keep();
CREATE TRIGGER short AFTER INSERT ON fee_accounts FOR EACH ROW
  WHEN (octet_length(NEW.public_key) > 200 OR octet_length(NEW.sealed) > 2000)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON fee_accounts FOR EACH ROW
  WHEN ((NEW.public_key IS DISTINCT FROM OLD.public_key AND octet_length(NEW.public_key) > 200)
        OR (NEW.sealed IS DISTINCT FROM OLD.sealed AND octet_length(NEW.sealed) > 2000))
  EXECUTE FUNCTION too_long();

-- (As 0026 has it; the ingestor reports what arrived in customers' accounts, and the signing
-- service that a fee account runs low.)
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
          'fees.low')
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

REVOKE ALL ON FUNCTION account_watch_forward() FROM PUBLIC;
