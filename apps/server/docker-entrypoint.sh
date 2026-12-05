#!/bin/sh
# ===========================================
# LibreDiary Server - Docker Entrypoint
# Runs migrations and seed before starting the server
#
# Developed by Akaal Creatives
# https://www.akaalcreatives.com
# ===========================================

set -e

echo "=== LibreDiary Server Entrypoint ==="

# ------------------------------------------
# 0. Build DATABASE_URL from POSTGRES_* variables if not set
# ------------------------------------------
if [ -z "$DATABASE_URL" ]; then
  if [ -n "$POSTGRES_USER" ] && [ -n "$POSTGRES_PASSWORD" ] && [ -n "$POSTGRES_DB" ]; then
    DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST:-postgres}:${POSTGRES_PORT:-5432}/${POSTGRES_DB}"
    export DATABASE_URL
    echo "DATABASE_URL constructed from POSTGRES_* variables."
  else
    echo "Error: DATABASE_URL is not set and POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB are required to construct it."
    exit 1
  fi
fi

# Use only the tools installed in the image. Never call npx: it downloads a
# missing package at start-up.
PATH="/app/apps/server/node_modules/.bin:/app/node_modules/.bin:$PATH"
export PATH

for tool in prisma tsx; do
  if ! command -v "$tool" >/dev/null; then
    echo "Error: '$tool' is not installed in this image."
    exit 1
  fi
done

# Prisma commands must run from apps/server where prisma.config.ts lives
cd /app/apps/server

# ------------------------------------------
# 1. Push database schema
# ------------------------------------------
echo "Pushing database schema..."
# No --accept-data-loss: a change that would delete data must stop start-up.
if ! prisma db push; then
  echo "Error: schema update failed, so the server did not start. No data-loss change was applied."
  echo "Read the Prisma message above. If it reports possible data loss, back up the database,"
  echo "then see 'Database Migrations' in docs/deployment.md."
  exit 1
fi
echo "Database schema up to date."

# ------------------------------------------
# 2. Run custom SQL migrations (search vectors, etc.)
# ------------------------------------------
echo "Running custom SQL migrations..."
tsx prisma/migrations/run-migrations.ts || {
  echo "Warning: custom SQL migrations failed (may already be applied)."
}

# ------------------------------------------
# 3. Seed database (idempotent — skips if super admin exists)
# ------------------------------------------
echo "Running database seed..."
tsx prisma/seed.ts || {
  echo "Warning: database seed failed."
}

# ------------------------------------------
# 4. Seed demo data when DEMO_MODE is enabled
# ------------------------------------------
if [ "$DEMO_MODE" = "true" ]; then
  echo "DEMO_MODE enabled — running demo reseed..."
  tsx prisma/seed-dev.ts || {
    echo "Warning: demo seed failed."
  }
fi

# ------------------------------------------
# 5. Create/reset super admin with random password
# ------------------------------------------
if [ "$SEED_ADMIN" = "true" ]; then
  echo "SEED_ADMIN enabled — creating super admin..."
  tsx prisma/seed-admin.ts || {
    echo "Warning: super admin seed failed."
  }
fi

echo "=== Entrypoint complete, starting server ==="

# Return to app root for the server process
cd /app

# Hand off to the main process (CMD)
exec "$@"
