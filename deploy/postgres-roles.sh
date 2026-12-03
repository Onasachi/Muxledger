#!/bin/sh
# Creates the roles that services connect with. Postgres runs this when it starts with an
# empty volume. On a database from before, run it once:
#
#   docker compose -f deploy/docker-compose.yml exec postgres sh /docker-entrypoint-initdb.d/10-roles.sh
#
# `muxledger migrate` grants each of them what it needs.
set -eu

role() {
  psql -q -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -v role="$1" -v password="$2" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN', :'role')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role') \gexec
ALTER ROLE :"role" PASSWORD :'password';
GRANT CONNECT ON DATABASE :"DBNAME" TO :"role";
SQL
}

psql -q -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -c "REVOKE ALL ON DATABASE \"$POSTGRES_DB\" FROM PUBLIC"
role muxledger_app "${APP_DB_PASSWORD:?}"
role muxledger_api "${API_DB_PASSWORD:?}"
role muxledger_ingestor "${INGESTOR_DB_PASSWORD:?}"
role muxledger_withdrawals "${WITHDRAWALS_DB_PASSWORD:?}"
role muxledger_reconciler "${RECONCILER_DB_PASSWORD:?}"
role muxledger_webhooks "${WEBHOOKS_DB_PASSWORD:?}"
# Only where developers sign in to make businesses of their own (docs/onboarding.md).
if [ -n "${ONBOARDING_DB_PASSWORD:-}" ]; then
  role muxledger_onboarding "$ONBOARDING_DB_PASSWORD"
fi
# Only where customers make accounts that they alone control (docs/self-custody.md).
if [ -n "${SIGN_DB_PASSWORD:-}" ]; then
  role muxledger_sign "$SIGN_DB_PASSWORD"
fi
