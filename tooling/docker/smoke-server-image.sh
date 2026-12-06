#!/usr/bin/env bash
# Boot the server image against a throwaway PostgreSQL and wait for /health.
# The network is internal (no internet), so nothing can be downloaded at start.
#
# Usage: smoke-server-image.sh <image> <upgrade-base-git-ref>
#
# Developed by Akaal Creatives
# https://www.akaalcreatives.com
set -euo pipefail

IMAGE="${1:?usage: $0 <image> <upgrade-base-git-ref>}"
BASE_REF="${2:?usage: $0 <image> <upgrade-base-git-ref>}"
NET="ld-smoke-$$"
PG="$NET-postgres"
APP="$NET-server"
OLD="$(mktemp -d)"

cleanup() {
  status=$?
  # Best effort: a container may not exist at the point of failure
  docker rm -f "$APP" "$PG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$OLD"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAILED: $*" >&2
  docker logs "$APP" >&2 || echo "(no server container)" >&2
  exit 1
}

db_url() { echo "postgresql://smoke:smoke@$PG:5432/$1"; }

sql() { # <database> <statement>
  docker exec "$PG" psql -U smoke -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"
}

start_server() { # <database> [docker run options]
  local database="$1"
  shift
  docker run -d --name "$APP" --network "$NET" \
    -e DATABASE_URL="$(db_url "$database")" \
    -e APP_SECRET=smoke-test-secret-of-at-least-32-characters \
    -e STORAGE_LOCAL_PATH=/app/data/files \
    -e BACKUP_LOCAL_PATH=/app/backups \
    "$@" "$IMAGE" >/dev/null
}

boot() { # <label> <database> [docker run options]
  local label="$1"
  shift
  echo "=== $label ==="
  start_server "$@"
  local deadline=$((SECONDS + 240))
  until docker exec "$APP" node -e \
    "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; do
    [ "$(docker inspect -f '{{.State.Running}}' "$APP")" = true ] || fail "$label: server exited"
    [ "$SECONDS" -lt "$deadline" ] || fail "$label: /health did not pass in time"
    sleep 3
  done
  # Capture once: "docker logs | grep -q" can fail under pipefail on a match
  local logs
  logs="$(docker logs "$APP" 2>&1)"
  printf '%s\n' "$logs"
  # The entrypoint continues after a failed seed or SQL migration run
  if grep -q '^Warning:' <<<"$logs"; then
    fail "$label: the entrypoint printed a warning"
  fi
  docker rm -f "$APP" >/dev/null
}

docker network create --internal "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" \
  -e POSTGRES_USER=smoke -e POSTGRES_PASSWORD=smoke -e POSTGRES_DB=fresh \
  postgres:16-alpine >/dev/null
# TCP check: the temporary server used during initialisation listens on the socket only
for attempt in $(seq 1 60); do
  docker exec "$PG" pg_isready -q -h 127.0.0.1 -U smoke && break
  [ "$attempt" -lt 60 ] || fail "PostgreSQL did not start"
  sleep 1
done

boot "First boot, empty database" fresh -e DEMO_MODE=true
boot "Second boot, same database" fresh -e DEMO_MODE=true
boot "Third boot, demo mode off" fresh

echo "=== Prepare a $BASE_REF database ==="
git archive "$BASE_REF" apps/server/prisma | tar -x -C "$OLD"
sql fresh 'CREATE DATABASE upgrade'
docker run --rm --network "$NET" -e DATABASE_URL="$(db_url upgrade)" \
  -v "$OLD/apps/server/prisma:/app/apps/server/old-prisma:ro" \
  -w /app/apps/server --entrypoint prisma "$IMAGE" db push --schema old-prisma/schema.prisma
docker run --rm --network "$NET" -e DATABASE_URL="$(db_url upgrade)" \
  -v "$OLD/apps/server/prisma/migrations:/app/apps/server/prisma/migrations:ro" \
  -w /app/apps/server --entrypoint tsx "$IMAGE" prisma/migrations/run-migrations.ts
sql upgrade "INSERT INTO \"User\"(id,email,\"updatedAt\") VALUES ('u1','smoke@example.com',now());
  INSERT INTO \"Organization\"(id,name,slug,\"updatedAt\") VALUES ('o1','Smoke','smoke',now());
  INSERT INTO \"Page\"(id,\"organizationId\",title,\"createdById\",\"updatedAt\",\"htmlContent\",\"yjsState\")
  VALUES ('p1','o1','Kept page','u1',now(),'<p>Kept body</p>','\x0000'),
  ('p2','o1','Kept state','u1',now(),NULL,'\x0102030405'),
  ('p3','o1','Kept blank','u1',now(),NULL,NULL);
  INSERT INTO \"Template\"(id,\"organizationId\",name,\"createdById\",\"updatedAt\",\"yjsState\")
  VALUES ('t1','o1','Kept template','u1',now(),'\\x0102030405');
  INSERT INTO \"PageVersion\"(id,\"pageId\",version,title,\"createdById\",\"yjsState\")
  VALUES ('v1','p1',1,'Kept version','u1','\\x0102030405')"

# Only the pages seeded here (start-up adds a welcome page), with a hash of both copies of its body
body_hashes() {
  sql upgrade "SELECT id, md5(coalesce(\"htmlContent\", 'NULL')),
    md5(coalesce(encode(\"yjsState\", 'hex'), 'NULL')) FROM \"Page\"
    WHERE id IN ('p1','p2','p3') ORDER BY id"
}
template_hash() {
  sql upgrade "SELECT md5(encode(\"yjsState\", 'hex')) FROM \"Template\" WHERE id='t1'"
}
version_hash() {
  sql upgrade "SELECT md5(concat_ws('|', \"pageId\", version, title, encode(\"yjsState\", 'hex'),
    \"createdById\", \"createdAt\")) FROM \"PageVersion\" WHERE id='v1'"
}
before="$(body_hashes)"
version_before="$(version_hash)"
[ -n "$version_before" ] || fail "the version was not seeded"
template_before="$(template_hash)"
[ -n "$template_before" ] || fail "the template was not seeded"
[ "$(wc -l <<<"$before")" = 3 ] || fail "the pages were not seeded"

boot "Upgrade boot from $BASE_REF" upgrade
boot "Second boot after upgrade" upgrade
[ "$(body_hashes)" = "$before" ] || fail "a page body changed during the upgrade from $BASE_REF"
[ "$(template_hash)" = "$template_before" ] ||
  fail "a template changed during the upgrade from $BASE_REF"
[ "$(version_hash)" = "$version_before" ] ||
  fail "a version changed during the upgrade from $BASE_REF"
# The new columns arrive empty: no data statement runs
[ "$(sql upgrade "SELECT count(*) FROM \"PageVersion\" WHERE id='v1'
  AND \"htmlContent\" IS NULL AND \"beforeRestoreOf\" IS NULL")" = 1 ] ||
  fail "the new PageVersion columns are not empty on the old version"
[ "$(sql upgrade "SELECT count(*) FROM \"Page\" WHERE id IN ('p1','p2','p3') AND NOT \"htmlFromYjs\"")" = 3 ] ||
  fail "htmlFromYjs is not false on the old pages"
[ "$(sql upgrade "SELECT count(*) FROM \"Page\" WHERE id IN ('p1','p2','p3')
  AND \"syncState\" = 'LEGACY' AND \"yjsLineage\" IS NULL AND \"contentRevision\" = 0")" = 3 ] ||
  fail "the old pages are not LEGACY after the upgrade"
[ "$(sql upgrade "SELECT count(*) FROM \"Template\" WHERE id='t1' AND \"htmlContent\" IS NULL")" = 1 ] ||
  fail "Template.htmlContent is not empty on the old template"
[ "$(sql upgrade "SELECT count(*) FROM \"Page\" WHERE id='p1' AND search_vector IS NOT NULL")" = 1 ] ||
  fail "the page from $BASE_REF did not survive the upgrade"

echo "=== A destructive schema change must stop start-up ==="
# shellcheck disable=SC2016  # $$ is SQL dollar quoting
sql upgrade 'ALTER TABLE "Page" ADD COLUMN smoke_extra text; UPDATE "Page" SET smoke_extra = $$keep$$'
start_server upgrade
code="$(timeout 240 docker wait "$APP")" || fail "server did not stop on a destructive change"
[ "$code" != 0 ] || fail "server exited with code 0 on a destructive change"
logs="$(docker logs "$APP" 2>&1)"
grep -q 'schema update failed' <<<"$logs" || fail "no clear refusal message"
[ "$(sql upgrade "SELECT count(*) FROM \"Page\" WHERE smoke_extra='keep'")" != 0 ] ||
  fail "data was deleted"

echo "Server image smoke test passed."
