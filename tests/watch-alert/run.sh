#!/usr/bin/env bash
# Runs the watch alert tests against a throwaway local Postgres, behind
# PostgREST (the API layer Supabase uses). Nothing here reaches the internet
# except the one-time PostgREST download. Needs PostgreSQL 14+ and Node 20+.
#
#   bash tests/watch-alert/run.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/watch-alert-tests"
VERSION="v18.0"
SHA256="28729c0247706677e65ceeeea73f39601eddcd86006721593c888dc031e93776"

PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -n "$PG_BIN" ] || PG_BIN="$(dirname "$(command -v initdb)")"

if [ -z "${POSTGREST_BIN:-}" ]; then
  POSTGREST_BIN="$CACHE/postgrest-$VERSION"
  if [ ! -x "$POSTGREST_BIN" ]; then
    mkdir -p "$CACHE"
    curl -fsSL -o "$CACHE/postgrest.tar.xz" \
      "https://github.com/PostgREST/postgrest/releases/download/$VERSION/postgrest-$VERSION-linux-static-x86-64.tar.xz"
    echo "$SHA256  $CACHE/postgrest.tar.xz" | sha256sum -c - >/dev/null
    tar -xJf "$CACHE/postgrest.tar.xz" -C "$CACHE"
    mv "$CACHE/postgrest" "$POSTGREST_BIN"
  fi
fi

WORK="$(mktemp -d)"
export PG_PORT="${PG_PORT:-55432}" REST_PORT="${REST_PORT:-55433}"
export JWT_SECRET="local-test-secret-that-is-long-enough-for-hs256"
export PSQL="$PG_BIN/psql" PGHOST=127.0.0.1 PGPORT="$PG_PORT" PGUSER=postgres PGDATABASE=postgres
cleanup() {
  [ -z "${REST_PID:-}" ] || kill "$REST_PID" 2>/dev/null || true
  "$PG_BIN/pg_ctl" -D "$WORK/db" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$WORK/db" -U postgres -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$WORK/db" -w -l "$WORK/pg.log" \
  -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$WORK -c fsync=off" start >/dev/null

"$PSQL" -qX -v ON_ERROR_STOP=1 -f "$ROOT/tests/watch-alert/supabase-stub.sql"
"$PSQL" -qX -v ON_ERROR_STOP=1 -f "$ROOT/supabase/schema.sql"
for file in "$ROOT"/supabase/migrations/*.sql; do
  "$PSQL" -qX -v ON_ERROR_STOP=1 -f "$file"
done

PGRST_DB_URI="postgres://authenticator@127.0.0.1:$PG_PORT/postgres" PGRST_DB_SCHEMAS=public \
PGRST_DB_ANON_ROLE=anon PGRST_JWT_SECRET="$JWT_SECRET" PGRST_SERVER_PORT="$REST_PORT" \
PGRST_SERVER_HOST=127.0.0.1 PGRST_LOG_LEVEL=crit "$POSTGREST_BIN" >"$WORK/rest.log" 2>&1 &
REST_PID=$!
for _ in $(seq 50); do
  curl -fs "http://127.0.0.1:$REST_PORT/" >/dev/null 2>&1 && break
  sleep 0.1
done

# One file at a time: they share the database, and the rollback test runs last.
node --test --test-concurrency=1 "$ROOT"/tests/watch-alert/*.test.mjs
