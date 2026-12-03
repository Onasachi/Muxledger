#!/bin/sh
# Writes deploy/.env with fresh secrets, ready to be filled in. Never overwrites one.
set -eu
cd "$(dirname "$0")"
if [ -e .env ]; then
  echo "deploy/.env exists already; not touching it" >&2
  exit 1
fi
umask 077
secret() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
while IFS= read -r line; do
  case "$line" in
    # Onboarding, and the signing page, are for those who choose them: docs/onboarding.md and
    # docs/self-custody.md
    ONBOARDING_* | SIGN_*) printf '%s\n' "$line" ;;
    POSTGRES_PASSWORD= | *_DB_PASSWORD= | MUXLEDGER_ENCRYPTION_KEY= | DASHBOARD_SECRET=)
      printf '%s%s\n' "$line" "$(secret)" ;;
    *) printf '%s\n' "$line" ;;
  esac
done < .env.example > .env
echo "wrote deploy/.env; now set the network, and whatever else you need"
