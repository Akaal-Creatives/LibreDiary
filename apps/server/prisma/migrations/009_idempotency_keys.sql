-- 009_idempotency_keys.sql
-- Idempotency-Key records for create-type requests (GitHub #186, Notion import)

CREATE TABLE IF NOT EXISTS "IdempotencyKey" (
  "id"             TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "scope"          TEXT NOT NULL,
  "key"            TEXT NOT NULL,
  "requestHash"    TEXT NOT NULL,
  "status"         TEXT NOT NULL DEFAULT 'in_progress',
  "responseStatus" INTEGER,
  "responseBody"   JSONB,
  "lockedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "IdempotencyKey_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "IdempotencyKey_status_check" CHECK ("status" IN ('in_progress', 'succeeded', 'failed')),
  CONSTRAINT "IdempotencyKey_organizationId_fkey" FOREIGN KEY ("organizationId")
    REFERENCES "Organization"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "IdempotencyKey_organizationId_scope_key_key"
  ON "IdempotencyKey"("organizationId", "scope", "key");
CREATE INDEX IF NOT EXISTS "IdempotencyKey_createdAt_idx" ON "IdempotencyKey"("createdAt");
