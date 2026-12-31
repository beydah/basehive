#!/bin/bash
# Keeps roles, the control database, the project template and existing project databases up to date. Called by entrypoint.sh;
# a separate script because "set -e" has no effect in a function called inside "if".
set -euo pipefail
PSQL=(gosu postgres psql -qX -v ON_ERROR_STOP=1)
"${PSQL[@]}" -d postgres -f /basehive/roles.sql
"${PSQL[@]}" -d postgres -c 'revoke connect on database postgres, template1 from public' -c "set client_min_messages = error"
# Control database: projects, team, sessions, activity log
[ "$("${PSQL[@]}" -At -d postgres -c "select count(*) from pg_database where datname = 'basehive_control'")" = 1 ] || "${PSQL[@]}" -d postgres -c 'create database basehive_control owner basehive_hub'
"${PSQL[@]}" -d postgres -c 'revoke all on database basehive_control from public'
"${PSQL[@]}" -d basehive_control -c 'alter schema public owner to basehive_hub' -c 'revoke all on schema public from public'
# New projects are copied from this template: extensions and event triggers that need a superuser are already there
[ "$("${PSQL[@]}" -At -d postgres -c "select count(*) from pg_database where datname = 'basehive_template'")" = 1 ] || "${PSQL[@]}" -d postgres -c 'create database basehive_template'
"${PSQL[@]}" -d postgres -c 'alter database basehive_template with allow_connections true is_template true'
for db in basehive_template $("${PSQL[@]}" -At -d postgres -c "select datname from pg_database where datname ~ '^p_[a-z0-9_]+$' and datallowconn order by 1"); do
  "${PSQL[@]}" -d "$db" -f /basehive/project.sql
done
"${PSQL[@]}" -d postgres -c 'alter database basehive_template with allow_connections false'
