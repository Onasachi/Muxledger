-- Developers who ask for an invitation, and what became of their request.
--
-- The form is public, so what it takes is short. A request can be deleted at the command line, for
-- whoever wants theirs gone: it says nothing about money. What was asked stays as it was asked, and
-- it is decided once.

CREATE TABLE access_requests (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  email TEXT NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  project TEXT NOT NULL CHECK (btrim(project) <> ''),
  address TEXT CHECK (address ~ '^G[A-Z2-7]{55}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decision TEXT CHECK (decision IN ('approved', 'declined')),
  decided_at TIMESTAMPTZ,
  decided_by TEXT,
  invitation_id UUID REFERENCES invitations (id),
  CONSTRAINT access_requests_decided CHECK (
    (decision IS NULL) = (decided_at IS NULL) AND (decision IS NULL) = (decided_by IS NULL)
    AND (invitation_id IS NULL OR decision = 'approved')),
  CONSTRAINT access_requests_sane CHECK (
    created_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z'
    AND decided_at BETWEEN '1970-01-01 00:00Z' AND '9999-01-01 00:00Z')
);
CREATE INDEX access_requests_open ON access_requests (created_at) WHERE decision IS NULL;
-- One open request per email address: asking again changes nothing.
CREATE UNIQUE INDEX access_requests_open_email ON access_requests (lower(email))
  WHERE decision IS NULL;

CREATE TRIGGER access_requests_identity BEFORE UPDATE ON access_requests
  FOR EACH ROW EXECUTE FUNCTION identity_guard('decision', 'decided_at', 'decided_by',
                                               'invitation_id');
CREATE FUNCTION decided_once() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.decision IS NOT NULL THEN
    RAISE EXCEPTION 'this request was decided already'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_requests_decided_once BEFORE UPDATE ON access_requests
  FOR EACH ROW EXECUTE FUNCTION decided_once();
CREATE TRIGGER access_requests_keep BEFORE TRUNCATE ON access_requests
  FOR EACH STATEMENT EXECUTE FUNCTION keep();

-- What is written is short (as 0023 has it).
CREATE TRIGGER short AFTER INSERT ON access_requests FOR EACH ROW
  WHEN (octet_length(NEW.name) > 200 OR octet_length(NEW.email) > 320
        OR octet_length(NEW.project) > 2000 OR octet_length(NEW.address) > 200
        OR octet_length(NEW.decision) > 200 OR octet_length(NEW.decided_by) > 200)
  EXECUTE FUNCTION too_long();
CREATE TRIGGER short_still AFTER UPDATE ON access_requests FOR EACH ROW
  WHEN ((NEW.name IS DISTINCT FROM OLD.name AND octet_length(NEW.name) > 200)
        OR (NEW.email IS DISTINCT FROM OLD.email AND octet_length(NEW.email) > 320)
        OR (NEW.project IS DISTINCT FROM OLD.project AND octet_length(NEW.project) > 2000)
        OR (NEW.address IS DISTINCT FROM OLD.address AND octet_length(NEW.address) > 200)
        OR (NEW.decision IS DISTINCT FROM OLD.decision AND octet_length(NEW.decision) > 200)
        OR (NEW.decided_by IS DISTINCT FROM OLD.decided_by AND octet_length(NEW.decided_by) > 200))
  EXECUTE FUNCTION too_long();

-- An invitation that onboarding makes, for a request, lets one developer in, for a month at most.
CREATE FUNCTION onboarding_invitation() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF session_user = 'muxledger_onboarding'
     AND (NEW.uses_left <> 1 OR NEW.expires_at > now() + interval '31 days') THEN
    RAISE EXCEPTION 'onboarding makes invitations for one developer, for a month at most'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invitations_onboarding BEFORE INSERT ON invitations
  FOR EACH ROW EXECUTE FUNCTION onboarding_invitation();

REVOKE ALL ON FUNCTION decided_once() FROM PUBLIC;
REVOKE ALL ON FUNCTION onboarding_invitation() FROM PUBLIC;
