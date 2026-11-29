#!/bin/sh
# Creates the roles that services connect with. Postgres runs this when it starts with an
# empty volume. On a database from before, run it once:
#
#   docker compose -f deploy/docker-compose.yml exec postgres sh /docker-entrypoint-initdb.d/10-roles.sh
set -eu
: "${APP_DB_PASSWORD:?}" "${WEBHOOKS_DB_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app="$APP_DB_PASSWORD" -v webhooks="$WEBHOOKS_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN', r) FROM unnest(ARRAY['muxledger_app','muxledger_webhooks']) r
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec
ALTER ROLE muxledger_app PASSWORD :'app';
ALTER ROLE muxledger_webhooks PASSWORD :'webhooks';
REVOKE ALL ON DATABASE :DBNAME FROM PUBLIC;
GRANT CONNECT ON DATABASE :DBNAME TO muxledger_app, muxledger_webhooks;
SQL
