-- Customers who hold their own money. Each has an account on Stellar that only they control:
-- MuxLedger, the business and whoever pays the fees have no say over it.
--
-- A business asks for a customer's account, and gets a link to the signing page. The customer
-- opens it and makes their account there: with a passkey (a smart account of their own, C...) or
-- with their wallet (its own account, G...). Payments are asked for in the same way, and the
-- customer approves each one on the signing page; nothing leaves their account otherwise.
--
-- The API asks (muxledger_api); the signing service does what the customer approved
-- (muxledger_sign). Neither can do the other's part.

CREATE TABLE customer_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants (id),
  -- The business's own ID of its customer.
  external_ref TEXT NOT NULL CHECK (btrim(external_ref) <> ''),
  -- What the customer made, on the signing page: once.
  kind TEXT CHECK (kind IN ('passkey', 'wallet')),
  address TEXT CHECK (address ~ '^[CG][A-Z2-7]{55}$'),
  set_up_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_ref),
  UNIQUE (tenant_id, id),
  CONSTRAINT customer_accounts_set_up CHECK (
    (kind IS NULL) = (address IS NULL) AND (kind IS NULL) = (set_up_at IS NULL)
    AND (kind IS NULL OR (kind = 'passkey') = (address LIKE 'C%'))),
  CONSTRAINT customer_accounts_sane CHECK (
    created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND set_up_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
-- One customer to an address, in a business: what arrives there is theirs.
CREATE UNIQUE INDEX customer_accounts_address ON customer_accounts (tenant_id, address)
  WHERE address IS NOT NULL;

-- The passkeys of an account: the first, and the backup devices that its owner adds. One is a
-- signer of the account from `signer_since`: the first once the account is deployed, a backup once
-- the owner's `add_signer` lands.
CREATE TABLE passkeys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  customer_account_id UUID NOT NULL,
  credential_id BYTEA NOT NULL UNIQUE CHECK (octet_length(credential_id) BETWEEN 1 AND 1023),
  -- P-256, uncompressed.
  public_key BYTEA NOT NULL CHECK (octet_length(public_key) = 65 AND get_byte(public_key, 0) = 4),
  -- As the account knows it: the public key, the hash of the signing page's domain, the
  -- credential ID.
  key_data BYTEA NOT NULL,
  signer_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_account_id, id),
  FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts (tenant_id, id),
  CONSTRAINT passkeys_key_data CHECK (
    octet_length(key_data) = 97 + octet_length(credential_id)
    AND substring(key_data FROM 1 FOR 65) = public_key
    AND substring(key_data FROM 98) = credential_id),
  CONSTRAINT passkeys_sane CHECK (
    created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND signer_since BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);

-- What a customer is asked to do on the signing page: make their account, approve a payment, or
-- add a backup device. The link to it carries a secret, of which only the hash is kept.
CREATE TABLE signing_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  customer_account_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('set_up', 'payment', 'add_device')),
  token_hash BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  -- A payment: what leaves, and where to. The customer sees exactly that.
  asset_id UUID,
  amount NUMERIC(39, 0) CHECK (amount > 0),
  destination TEXT CHECK (destination ~ '^([GC][A-Z2-7]{55}|[MW][A-Z2-7]{68})$'),
  -- Where the customer goes back to, in the business's app.
  return_url TEXT CHECK (return_url ~ '^https?://[^[:space:]]+$'),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN (
    'waiting', 'submitted', 'confirmed', 'failed', 'declined', 'cancelled', 'expired')),
  -- The passkey that it sets up the account with or adds, or that approved it.
  passkey_id UUID,
  -- What the customer signs: the challenge that their passkey or wallet signs, and the
  -- authorization entry, as XDR (unsigned while it waits, signed once it is submitted), with the
  -- ledger after which it can no longer be used.
  challenge BYTEA CHECK (octet_length(challenge) = 32),
  entry TEXT,
  expiration_ledger INTEGER CHECK (expiration_ledger > 0),
  tx_hash TEXT CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
  error TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_account_id) REFERENCES customer_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES assets (tenant_id, id),
  FOREIGN KEY (customer_account_id, passkey_id) REFERENCES passkeys (customer_account_id, id),
  CONSTRAINT signing_requests_payment CHECK (CASE WHEN kind = 'payment'
    THEN num_nulls(asset_id, amount, destination) = 0
    ELSE num_nonnulls(asset_id, amount, destination) = 0 END),
  CONSTRAINT signing_requests_signed CHECK (
    status NOT IN ('submitted', 'confirmed')
    OR kind = 'set_up' OR (entry IS NOT NULL AND expiration_ledger IS NOT NULL)),
  CONSTRAINT signing_requests_sane CHECK (
    amount <> 'NaN'
    AND expires_at > created_at AND expires_at <= created_at + interval '31 days'
    AND expires_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND updated_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
CREATE INDEX signing_requests_account ON signing_requests (customer_account_id, created_at);
CREATE INDEX signing_requests_kind ON signing_requests (tenant_id, kind, created_at);
-- What the signing service still has to see through.
CREATE INDEX signing_requests_open ON signing_requests (updated_at)
  WHERE status IN ('waiting', 'submitted');

-- ---------------------------------------------------------------- what may change, and how

CREATE TRIGGER customer_accounts_identity BEFORE UPDATE ON customer_accounts
  FOR EACH ROW EXECUTE FUNCTION identity_guard('kind', 'address', 'set_up_at');
CREATE TRIGGER passkeys_identity BEFORE UPDATE ON passkeys
  FOR EACH ROW EXECUTE FUNCTION identity_guard('signer_since');
CREATE TRIGGER signing_requests_identity BEFORE UPDATE ON signing_requests
  FOR EACH ROW EXECUTE FUNCTION identity_guard('status', 'passkey_id', 'challenge', 'entry',
                                               'expiration_ledger', 'tx_hash', 'error',
                                               'updated_at');

-- An account is set up once, and a passkey becomes a signer once; when, the database says.
CREATE FUNCTION set_up_once() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'customer_accounts' THEN
    IF TG_OP = 'INSERT' THEN
      NEW.kind := NULL;
      NEW.address := NULL;
      NEW.set_up_at := NULL;
    ELSIF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.address IS DISTINCT FROM OLD.address
          OR NEW.set_up_at IS DISTINCT FROM OLD.set_up_at THEN
      IF OLD.kind IS NOT NULL THEN
        RAISE EXCEPTION 'an account is set up once'
          USING ERRCODE = 'integrity_constraint_violation';
      END IF;
      NEW.set_up_at := now();
    END IF;
  ELSE
    IF TG_OP = 'INSERT' THEN
      NEW.signer_since := NULL;
    ELSIF NEW.signer_since IS DISTINCT FROM OLD.signer_since THEN
      IF OLD.signer_since IS NOT NULL THEN
        RAISE EXCEPTION 'a passkey becomes a signer once'
          USING ERRCODE = 'integrity_constraint_violation';
      END IF;
      NEW.signer_since := now();
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_accounts_once BEFORE INSERT OR UPDATE ON customer_accounts
  FOR EACH ROW EXECUTE FUNCTION set_up_once();
CREATE TRIGGER passkeys_once BEFORE INSERT OR UPDATE ON passkeys
  FOR EACH ROW EXECUTE FUNCTION set_up_once();

-- A request goes forward, and each side does its own part. The API asks, and may call off what
-- still waits; the signing service sees through what the customer did, and may ask for a backup
-- device, for an hour, on the page where an account was just made. What was signed stays.
CREATE FUNCTION signing_request_forward() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'waiting' OR num_nonnulls(NEW.passkey_id, NEW.challenge, NEW.entry,
                                                NEW.expiration_ledger, NEW.tx_hash, NEW.error) > 0
    THEN
      RAISE EXCEPTION 'a request starts out waiting, and nothing done'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF session_user = 'muxledger_sign'
       AND (NEW.kind <> 'add_device' OR NEW.expires_at > now() + interval '1 hour') THEN
      RAISE EXCEPTION 'the signing service asks for nothing but a backup device, for an hour'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status = 'waiting'
           AND NEW.status IN ('waiting', 'submitted', 'confirmed', 'failed', 'declined',
                              'cancelled', 'expired'))
          OR (OLD.status = 'submitted' AND NEW.status IN ('submitted', 'confirmed', 'failed'))) THEN
    RAISE EXCEPTION 'a request does not go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status <> 'waiting'
     AND (NEW.passkey_id IS DISTINCT FROM OLD.passkey_id
          OR NEW.challenge IS DISTINCT FROM OLD.challenge OR NEW.entry IS DISTINCT FROM OLD.entry
          OR NEW.expiration_ledger IS DISTINCT FROM OLD.expiration_ledger) THEN
    RAISE EXCEPTION 'what was signed stays' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (CASE session_user
        WHEN 'muxledger_api' THEN NEW IS DISTINCT FROM OLD
          AND NOT (OLD.status = 'waiting' AND NEW.status = 'cancelled')
        WHEN 'muxledger_sign' THEN NEW.status = 'cancelled'
        ELSE false
      END) THEN
    RAISE EXCEPTION 'that is for the other side to do' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER signing_requests_forward BEFORE INSERT OR UPDATE ON signing_requests
  FOR EACH ROW EXECUTE FUNCTION signing_request_forward();

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_accounts', 'passkeys', 'signing_requests'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE OR TRUNCATE ON %I
                    FOR EACH STATEMENT EXECUTE FUNCTION keep()', t || '_keep', t);
  END LOOP;
END $$;

-- What is written is short (as 0023 has it).
CREATE TRIGGER short AFTER INSERT ON customer_accounts FOR EACH ROW
  WHEN (octet_length(NEW.external_ref) > 2000 OR octet_length(NEW.kind) > 200
        OR octet_length(NEW.address) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON customer_accounts FOR EACH ROW
  WHEN ((NEW.external_ref IS DISTINCT FROM OLD.external_ref
         AND octet_length(NEW.external_ref) > 2000)
        OR (NEW.kind IS DISTINCT FROM OLD.kind AND octet_length(NEW.kind) > 200)
        OR (NEW.address IS DISTINCT FROM OLD.address AND octet_length(NEW.address) > 200))
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short AFTER INSERT ON passkeys FOR EACH ROW
  WHEN (octet_length(NEW.credential_id) > 1023 OR octet_length(NEW.public_key) > 200
        OR octet_length(NEW.key_data) > 2000)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON passkeys FOR EACH ROW
  WHEN ((NEW.credential_id IS DISTINCT FROM OLD.credential_id
         AND octet_length(NEW.credential_id) > 1023)
        OR (NEW.public_key IS DISTINCT FROM OLD.public_key AND octet_length(NEW.public_key) > 200)
        OR (NEW.key_data IS DISTINCT FROM OLD.key_data AND octet_length(NEW.key_data) > 2000))
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short AFTER INSERT ON signing_requests FOR EACH ROW
  WHEN (octet_length(NEW.kind) > 200 OR octet_length(NEW.token_hash) > 200
        OR octet_length(NEW.destination) > 200 OR octet_length(NEW.return_url) > 2000
        OR octet_length(NEW.status) > 200 OR octet_length(NEW.challenge) > 200
        OR octet_length(NEW.entry) > 100000 OR octet_length(NEW.tx_hash) > 200
        OR octet_length(NEW.error) > 4000)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON signing_requests FOR EACH ROW
  WHEN ((NEW.kind IS DISTINCT FROM OLD.kind AND octet_length(NEW.kind) > 200)
        OR (NEW.token_hash IS DISTINCT FROM OLD.token_hash AND octet_length(NEW.token_hash) > 200)
        OR (NEW.destination IS DISTINCT FROM OLD.destination
            AND octet_length(NEW.destination) > 200)
        OR (NEW.return_url IS DISTINCT FROM OLD.return_url AND octet_length(NEW.return_url) > 2000)
        OR (NEW.status IS DISTINCT FROM OLD.status AND octet_length(NEW.status) > 200)
        OR (NEW.challenge IS DISTINCT FROM OLD.challenge AND octet_length(NEW.challenge) > 200)
        OR (NEW.entry IS DISTINCT FROM OLD.entry AND octet_length(NEW.entry) > 100000)
        OR (NEW.tx_hash IS DISTINCT FROM OLD.tx_hash AND octet_length(NEW.tx_hash) > 200)
        OR (NEW.error IS DISTINCT FROM OLD.error AND octet_length(NEW.error) > 4000))
  EXECUTE FUNCTION too_long();

-- ---------------------------------------------------------------- webhooks

-- (As 0021 has it, and the signing service reports what customers did.)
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
       WHEN 'muxledger_sign' THEN NEW.event_type IN
         ('account.ready','payment.confirmed','payment.failed','payment.declined','device.added')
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

REVOKE ALL ON FUNCTION set_up_once() FROM PUBLIC;
REVOKE ALL ON FUNCTION signing_request_forward() FROM PUBLIC;
