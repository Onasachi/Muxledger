#!/bin/sh
# Runs MuxLedger where the database is looked after by somebody else, such as Render: all services in
# one process, for Testnet. Or any command of the command line, if one is given.
#
# Whoever owns the database migrates it. What serves connects as muxledger_app, which can neither
# change tables nor switch off triggers, and does not know the owner's password.
set -eu
cd "$(dirname "$0")"
[ $# -gt 0 ] || set -- serve
case "$1" in
  migrate) DATABASE_URL="$OWNER_DATABASE_URL" ;;
  *)
    if [ "$1" = serve ]; then node database.mjs set-up; fi
    DATABASE_URL="$(node database.mjs url)"
    ;;
esac
export DATABASE_URL
exec env -u OWNER_DATABASE_URL -u APP_DB_PASSWORD \
  node --enable-source-maps apps/muxledger/dist/main.js "$@"
