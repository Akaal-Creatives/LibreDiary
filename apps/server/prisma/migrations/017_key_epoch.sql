-- 017_key_epoch.sql
-- Key numbers (LD-25.1): each sealed item names the workspace key that sealed it, and the
-- shares of an older key have a table of their own. Additive only: everything that exists gets
-- number 1, and no content changes.
-- From `prisma migrate diff`, with IF NOT EXISTS so that it can run again.

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN IF NOT EXISTS "keyEpoch" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "Page" ADD COLUMN IF NOT EXISTS "htmlKeyEpoch" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "yjsKeyEpoch" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "PageVersion" ADD COLUMN IF NOT EXISTS "htmlKeyEpoch" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "yjsKeyEpoch" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "PageContentBackup" ADD COLUMN IF NOT EXISTS "keyEpoch" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "keyEpoch" INTEGER NOT NULL DEFAULT 1;

-- CreateIndex
-- /uploads finds the key number of a file by its path
CREATE INDEX IF NOT EXISTS "File_storagePath_idx" ON "File"("storagePath");

-- AlterTable
ALTER TABLE "Template" ADD COLUMN IF NOT EXISTS "htmlKeyEpoch" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "yjsKeyEpoch" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "WorkspaceKeyShare" ADD COLUMN IF NOT EXISTS "keyEpoch" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE IF NOT EXISTS "RetiredKeyShare" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "keyEpoch" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "encryptedKey" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "sharedByPublicKey" TEXT NOT NULL,
    "kemCiphertext" TEXT,
    "previousEncryptedKey" TEXT,
    "previousNonce" TEXT,
    "previousSharedByPublicKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RetiredKeyShare_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RetiredKeyShare_userId_idx" ON "RetiredKeyShare"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "RetiredKeyShare_organizationId_userId_keyEpoch_key" ON "RetiredKeyShare"("organizationId", "userId", "keyEpoch");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'RetiredKeyShare_organizationId_fkey' AND conrelid = '"RetiredKeyShare"'::regclass) THEN
    ALTER TABLE "RetiredKeyShare" ADD CONSTRAINT "RetiredKeyShare_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'RetiredKeyShare_userId_fkey' AND conrelid = '"RetiredKeyShare"'::regclass) THEN
    ALTER TABLE "RetiredKeyShare" ADD CONSTRAINT "RetiredKeyShare_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
