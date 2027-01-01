#!/bin/bash
# Starts Postgres and brings roles, passwords and extensions up to date on every start (idempotent).
# Passwords are derived from BASEHIVE_SECRET: after changing the secret a restart is enough.
set -euo pipefail
export PGDATA="${PGDATA:-/var/lib/postgresql/data}"
rm -f /tmp/basehive-ready
BASEHIVE_SECRET="${BASEHIVE_SECRET:-}"
# An installation without any settings (compose.one-click.yml): the secret is made here once and shared with the app through a volume
if [ -z "$BASEHIVE_SECRET" ] && [ -n "${BASEHIVE_SECRET_FILE:-}" ]; then
  if [ ! -s "$BASEHIVE_SECRET_FILE" ]; then
    if [ -s "$PGDATA/PG_VERSION" ]; then
      echo "There is data, but $BASEHIVE_SECRET_FILE is missing. Put the old secret back (docs/backups.md)." >&2; exit 1
    fi
    (umask 077; openssl rand -hex 32 >"$BASEHIVE_SECRET_FILE.new")
    chown 10001:10001 "$BASEHIVE_SECRET_FILE.new" # the user of the app; root can read it anyway
    mv "$BASEHIVE_SECRET_FILE.new" "$BASEHIVE_SECRET_FILE"
  fi
  BASEHIVE_SECRET="$(cat "$BASEHIVE_SECRET_FILE")"
fi
export BASEHIVE_SECRET
if [ "${#BASEHIVE_SECRET}" -lt 32 ]; then echo "BASEHIVE_SECRET must have at least 32 characters" >&2; exit 1; fi
# Never used over the network (pg_hba rejects it); the official image insists on a value
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
derive() { printf '%s' "$1" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$(printf '%s' "$BASEHIVE_SECRET" | od -An -v -tx1 | tr -d ' \n')" -r | cut -d' ' -f1; }
prepare() {
  local pid=$1 i
  for i in $(seq 1 300); do
    # Wait for the real process (PID 1), not for the temporary server of the first setup
    [ "$(head -1 "$PGDATA/postmaster.pid" 2>/dev/null)" = "1" ] && gosu postgres psql -qXAt -d postgres -c 'select 1' >/dev/null 2>&1 && break
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 0.5
  done
  PW_HUB="$(derive db:basehive_hub)"; export PW_HUB
  for i in 1 2 3 4 5; do
    if bash /basehive/setup.sh; then
      touch /tmp/basehive-ready; echo "basehive: roles, template and project databases are ready"; return 0
    fi
    sleep 2
  done
  echo "basehive: setup failed" >&2; kill -TERM "$pid"; return 1
}
prepare $$ &
exec docker-entrypoint.sh "$@"
