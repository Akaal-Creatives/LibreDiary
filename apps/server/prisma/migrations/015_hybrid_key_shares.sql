-- 015_hybrid_key_shares.sql
-- Hybrid key shares (LD-21.2): a second key pair for each user, and a format version for
-- each workspace key share. Additive only: every existing share stays valid as version 1.
-- From `prisma migrate diff`, with IF NOT EXISTS so that it can run again.

-- AlterTable
ALTER TABLE "UserEncryption" ADD COLUMN IF NOT EXISTS "encryptedPqPrivateKey" TEXT,
ADD COLUMN IF NOT EXISTS "pqPublicKey" TEXT;

-- AlterTable
ALTER TABLE "WorkspaceKeyShare" ADD COLUMN IF NOT EXISTS "kemCiphertext" TEXT,
ADD COLUMN IF NOT EXISTS "previousEncryptedKey" TEXT,
ADD COLUMN IF NOT EXISTS "previousNonce" TEXT,
ADD COLUMN IF NOT EXISTS "previousSharedByPublicKey" TEXT,
ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;
