-- Developers who sign in with a Stellar wallet, and the businesses they run from the dashboard.
--
-- A service of its own does that for them, as muxledger_onboarding. It may make a business, the
-- API keys for it and its webhook, and nothing that moves money. What it may change, it may only
-- change for a business that it made: one made by hand stays out of its reach. Whoever signs in
-- proves it with a signature of their wallet, and their key stays with them.

-- ---------------------------------------------------------------- who

-- Who may join. The code is not kept, only what it hashes to.
CREATE TABLE invitations (
  id UUID PRIMARY KEY,
  code_hash BYTEA NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
  note TEXT NOT NULL DEFAULT '',
  uses_left INTEGER NOT NULL CHECK (uses_left BETWEEN 0 AND 100000),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invitations_sane CHECK (
    expires_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);

-- A developer is a Stellar address, and nothing else is kept about them.
CREATE TABLE developers (
  id UUID PRIMARY KEY,
  address TEXT NOT NULL UNIQUE CHECK (address ~ '^G[A-Z2-7]{55}$'),
  invitation_id UUID REFERENCES invitations (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  CONSTRAINT developers_sane CHECK (
    created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND last_seen_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);

-- What a wallet was asked to sign. Each is used once, and soon.
CREATE TABLE sign_in_challenges (
  nonce TEXT PRIMARY KEY CHECK (nonce ~ '^[A-Za-z0-9_-]{32,64}$'),
  address TEXT NOT NULL CHECK (address ~ '^G[A-Z2-7]{55}$'),
  message TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  CONSTRAINT sign_in_challenges_sane CHECK (
    expires_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND used_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);

-- Who runs a business that was made here. One developer each, for now.
CREATE TABLE memberships (
  tenant_id UUID PRIMARY KEY REFERENCES tenants (id),
  developer_id UUID NOT NULL REFERENCES developers (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT memberships_sane CHECK (created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
CREATE INDEX memberships_developer ON memberships (developer_id);

-- Payout keys made for businesses that were made here, sealed with a key of their own. The service
-- that makes them cannot read them back; the one that signs payouts can.
CREATE TABLE operator_keys (
  id UUID PRIMARY KEY,
  public_key TEXT NOT NULL UNIQUE CHECK (public_key ~ '^G[A-Z2-7]{55}$'),
  sealed BYTEA NOT NULL CHECK (octet_length(sealed) >= 30),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT operator_keys_sane CHECK (created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
-- A key made for a business is that business's alone.
CREATE UNIQUE INDEX tenants_sealed_key ON tenants (operator_key_ref)
  WHERE operator_key_ref LIKE 'sealed:%';

-- What is written is short (as 0023 has it for the others).
CREATE TRIGGER short AFTER INSERT ON invitations FOR EACH ROW
  WHEN (octet_length(NEW.code_hash) > 200 OR octet_length(NEW.note) > 400)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON invitations FOR EACH ROW
  WHEN ((NEW.code_hash IS DISTINCT FROM OLD.code_hash AND octet_length(NEW.code_hash) > 200)
        OR (NEW.note IS DISTINCT FROM OLD.note AND octet_length(NEW.note) > 400))
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short AFTER INSERT ON developers FOR EACH ROW
  WHEN (octet_length(NEW.address) > 200) EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON developers FOR EACH ROW
  WHEN (NEW.address IS DISTINCT FROM OLD.address AND octet_length(NEW.address) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short AFTER INSERT ON sign_in_challenges FOR EACH ROW
  WHEN (octet_length(NEW.nonce) > 200 OR octet_length(NEW.address) > 200
        OR octet_length(NEW.message) > 1000)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON sign_in_challenges FOR EACH ROW
  WHEN ((NEW.nonce IS DISTINCT FROM OLD.nonce AND octet_length(NEW.nonce) > 200)
        OR (NEW.address IS DISTINCT FROM OLD.address AND octet_length(NEW.address) > 200)
        OR (NEW.message IS DISTINCT FROM OLD.message AND octet_length(NEW.message) > 1000))
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short AFTER INSERT ON operator_keys FOR EACH ROW
  WHEN (octet_length(NEW.public_key) > 200 OR octet_length(NEW.sealed) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON operator_keys FOR EACH ROW
  WHEN ((NEW.public_key IS DISTINCT FROM OLD.public_key AND octet_length(NEW.public_key) > 200)
        OR (NEW.sealed IS DISTINCT FROM OLD.sealed AND octet_length(NEW.sealed) > 200))
  EXECUTE FUNCTION too_long();

-- They stay as they were, but for what is said here.
CREATE TRIGGER invitations_identity BEFORE UPDATE ON invitations
  FOR EACH ROW EXECUTE FUNCTION identity_guard('uses_left');
CREATE TRIGGER developers_identity BEFORE UPDATE ON developers
  FOR EACH ROW EXECUTE FUNCTION identity_guard('last_seen_at');
CREATE TRIGGER sign_in_challenges_identity BEFORE UPDATE ON sign_in_challenges
  FOR EACH ROW EXECUTE FUNCTION identity_guard('used_at');
CREATE TRIGGER memberships_identity BEFORE UPDATE ON memberships
  FOR EACH ROW EXECUTE FUNCTION identity_guard();
CREATE TRIGGER operator_keys_identity BEFORE UPDATE ON operator_keys
  FOR EACH ROW EXECUTE FUNCTION identity_guard();
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['invitations','developers','memberships','operator_keys'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE OR TRUNCATE ON %I
                    FOR EACH STATEMENT EXECUTE FUNCTION keep()', t || '_keep', t);
  END LOOP;
END $$;
-- A challenge is of no use an hour after it ran out, and only then may it go.
CREATE TRIGGER sign_in_challenges_keep BEFORE TRUNCATE ON sign_in_challenges
  FOR EACH STATEMENT EXECUTE FUNCTION keep();
CREATE FUNCTION stale_challenge() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.expires_at > now() - interval '1 hour' THEN
    RAISE EXCEPTION 'a challenge stays for an hour after it runs out'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER sign_in_challenges_stale BEFORE DELETE ON sign_in_challenges
  FOR EACH ROW EXECUTE FUNCTION stale_challenge();

-- An invitation only runs out, and a challenge is used once.
CREATE FUNCTION used_up() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- (Each table in a branch of its own: the other has no such column.)
  IF TG_TABLE_NAME = 'invitations' THEN
    IF NEW.uses_left > OLD.uses_left THEN
      RAISE EXCEPTION 'an invitation is not used again'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  ELSIF OLD.used_at IS NOT NULL OR NEW.used_at IS NULL THEN
    RAISE EXCEPTION 'a challenge is used once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invitations_used_up BEFORE UPDATE ON invitations
  FOR EACH ROW EXECUTE FUNCTION used_up();
CREATE TRIGGER sign_in_challenges_used_up BEFORE UPDATE ON sign_in_challenges
  FOR EACH ROW EXECUTE FUNCTION used_up();

-- ---------------------------------------------------------------- what onboarding may do

-- Whether a row was written by this transaction. (A business that onboarding makes, it makes in one,
-- without savepoints.)
CREATE FUNCTION written_now(xmin_of_row XID) RETURNS BOOLEAN LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT xmin_of_row::text = (pg_current_xact_id()::text::numeric % 4294967296)::text
$$;

-- Whether a business is being made in this transaction: its row was written by it, and nobody runs
-- it yet. (Setting the webhook of one that somebody runs writes its row too; that does not make it
-- new. Who runs it is said last, when it is made.)
CREATE FUNCTION made_now(tenant UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM tenants t WHERE t.id = tenant AND written_now(t.xmin))
     AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = tenant)
$$;

-- Whether a business was made here, for a developer.
CREATE FUNCTION hosted(tenant UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = tenant)
$$;

-- What onboarding writes is about a business that it made now, or made before. A business it
-- makes signs payouts with a key it made for it, now.
CREATE FUNCTION onboarding_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  tenant UUID;
  allowed BOOLEAN;
BEGIN
  IF session_user <> 'muxledger_onboarding' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    tenant := OLD.tenant_id;
  ELSE
    tenant := NEW.tenant_id;
  END IF;
  IF TG_TABLE_NAME = 'api_keys' THEN
    allowed := hosted(tenant);
  ELSIF TG_TABLE_NAME = 'audit_log' THEN
    allowed := NEW.actor ~ '^developer:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               AND NEW.action IN ('tenant.created','asset.added','api_key.created','api_key.revoked',
                                  'webhook.set','webhook.secret_rotated')
               AND (made_now(tenant) OR hosted(tenant));
  ELSIF TG_TABLE_NAME = 'ledger_accounts' THEN
    allowed := NEW.kind IN ('world','suspense') AND made_now(tenant);
  ELSE
    allowed := made_now(tenant);
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'onboarding does not do that to business %', tenant
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION onboarding_tenant_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_onboarding' AND NOT EXISTS (
       SELECT 1 FROM operator_keys k
        WHERE NEW.operator_key_ref = 'sealed:' || k.id AND written_now(k.xmin)) THEN
    RAISE EXCEPTION 'a business made here pays out with a key made for it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tenants_onboarding BEFORE INSERT ON tenants
  FOR EACH ROW EXECUTE FUNCTION onboarding_tenant_guard();
CREATE TRIGGER api_keys_onboarding BEFORE INSERT ON api_keys
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER audit_log_onboarding BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER ledger_accounts_onboarding BEFORE INSERT ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER assets_onboarding BEFORE INSERT ON assets
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER deposit_id_counters_onboarding BEFORE INSERT ON deposit_id_counters
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER ingest_cursor_onboarding BEFORE INSERT OR UPDATE ON ingest_cursor
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER memberships_onboarding BEFORE INSERT ON memberships
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();
CREATE TRIGGER unlisted_tokens_onboarding BEFORE DELETE ON unlisted_tokens
  FOR EACH ROW EXECUTE FUNCTION onboarding_guard();

-- Sets where the webhooks of a business made here go, and a new secret for them, sealed by the
-- caller. The old secret is not shown to anybody, nor to the caller.
CREATE FUNCTION hosted_set_webhook(tenant UUID, developer UUID, set_url BOOLEAN, url TEXT,
                                   sealed BYTEA, overlap_hours INTEGER) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memberships m
                  WHERE m.tenant_id = tenant AND m.developer_id = developer) THEN
    RAISE EXCEPTION 'business % is not run by developer %', tenant, developer
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF overlap_hours NOT BETWEEN 0 AND 168 THEN
    RAISE EXCEPTION 'the old secret is kept for 0 to 168 hours' USING ERRCODE = 'check_violation';
  END IF;
  -- (Where it may not go is checked where it is sent, and before; this is the least of it.)
  IF set_url AND url IS NOT NULL AND url !~ '^https://[^/?#@[:space:]]+(/[^[:space:]]*)?$' THEN
    RAISE EXCEPTION 'a webhook goes to an https:// URL' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE tenants t
     SET webhook_url = CASE WHEN set_url THEN url ELSE t.webhook_url END,
         webhook_secret_prev = t.webhook_secret,
         webhook_secret_prev_until = CASE WHEN t.webhook_secret IS NULL THEN NULL
                                          ELSE now() + make_interval(hours => overlap_hours) END,
         webhook_secret = sealed
   WHERE t.id = tenant;
  INSERT INTO audit_log (tenant_id, actor, action, detail)
  VALUES (tenant, 'developer:' || developer,
          CASE WHEN set_url THEN 'webhook.set' ELSE 'webhook.secret_rotated' END,
          CASE WHEN set_url THEN jsonb_build_object('url', url) ELSE '{}'::jsonb END);
END $$;

-- Revokes a key of a business made here. A key that was revoked stays so: onboarding cannot write
-- the column itself, or it could take that back.
CREATE FUNCTION hosted_revoke_api_key(tenant UUID, developer UUID, api_key UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memberships m
                  WHERE m.tenant_id = tenant AND m.developer_id = developer) THEN
    RAISE EXCEPTION 'business % is not run by developer %', tenant, developer
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE api_keys k SET revoked_at = now()
   WHERE k.id = api_key AND k.tenant_id = tenant AND k.revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, target)
  VALUES (tenant, 'developer:' || developer, 'api_key.revoked', api_key::text);
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION written_now(XID) FROM PUBLIC;
REVOKE ALL ON FUNCTION made_now(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION hosted(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION used_up() FROM PUBLIC;
REVOKE ALL ON FUNCTION stale_challenge() FROM PUBLIC;
REVOKE ALL ON FUNCTION onboarding_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION onboarding_tenant_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION hosted_set_webhook(UUID, UUID, BOOLEAN, TEXT, BYTEA, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION hosted_revoke_api_key(UUID, UUID, UUID) FROM PUBLIC;
