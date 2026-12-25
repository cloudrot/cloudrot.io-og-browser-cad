#!/usr/bin/env bash
# Tester skemaet i en midlertidig Postgres. Rører ikke Supabase.
# Kræver Postgres 15+ (initdb/pg_ctl/psql). Som root køres det via brugeren postgres.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
bin="${PG_BIN:-$(pg_config --bindir)}"
tmp="$(mktemp -d)"
as=(); if [ "$(id -u)" = 0 ]; then chown postgres "$tmp"; as=(runuser -u postgres --); fi
trap '"${as[@]}" "$bin/pg_ctl" -D "$tmp/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
"${as[@]}" "$bin/initdb" -D "$tmp/db" -U postgres -A trust -E UTF8 --locale=C >/dev/null
"${as[@]}" "$bin/pg_ctl" -D "$tmp/db" -o "-k $tmp -c listen_addresses=''" -l "$tmp/log" -w start >/dev/null
sql() { "${as[@]}" psql -h "$tmp" -U postgres -X -q -v ON_ERROR_STOP=1 < "$1"; }
sql "$here/tests/bootstrap_local.sql"
for f in "$here"/migrations/*.sql; do sql "$f"; done
sql "$here/seed.sql"
sql "$here/seed.sql"   # skal kunne køres to gange
sql "$here/tests/schema_test.sql" 2>&1 | grep -E 'ok -|FEJL|ERROR|BESTÅET'
