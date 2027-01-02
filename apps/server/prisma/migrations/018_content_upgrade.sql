-- 018_content_upgrade.sql
-- The upgrade to content format 2 (LD-25.3). Additive only: no content changes, and nothing
-- uses these columns while E2EE_UPGRADE_ENABLED is off.
-- From `prisma migrate diff`, with IF NOT EXISTS so that it can run again.

-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'UpgradeItemKind' AND n.nspname = current_schema()) THEN
    CREATE TYPE "UpgradeItemKind" AS ENUM ('PAGE', 'VERSION', 'TEMPLATE', 'SAVED_COPY', 'FILE');
  END IF;
END $$;

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN IF NOT EXISTS "contentUpgradeStartedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "contentUpgradedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "lockedOldKey" TEXT;

-- AlterTable
ALTER TABLE "PageVersion" ADD COLUMN IF NOT EXISTS "savedTextIsBody" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Template" ADD COLUMN IF NOT EXISTS "savedTextIsBody" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "contentPath" TEXT,
ADD COLUMN IF NOT EXISTS "replacedPath" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "UnopenedItem" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "UpgradeItemKind" NOT NULL,
    "itemId" TEXT NOT NULL,
    "contentDigest" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "confirmedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnopenedItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "UnopenedItem_organizationId_kind_itemId_key" ON "UnopenedItem"("organizationId", "kind", "itemId");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'UnopenedItem_organizationId_fkey' AND conrelid = '"UnopenedItem"'::regclass) THEN
    ALTER TABLE "UnopenedItem" ADD CONSTRAINT "UnopenedItem_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'E2EE_UPGRADE_STARTED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'E2EE_UPGRADE_ITEM_DELETED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'E2EE_UPGRADE_FINISHED';
