-- 014_file_encrypted.sql
-- Marks files that the browser encrypted (GitHub #379), and workspaces whose key shares
-- are kept to open such files. Additive only: new columns with a default, so every
-- existing file stays marked as readable.

ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "encrypted" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Organization" ADD COLUMN IF NOT EXISTS "hasFileKeys" BOOLEAN NOT NULL DEFAULT false;

-- Encrypted now, or turned off with the keys not purged yet. Safe to run again.
UPDATE "Organization" SET "hasFileKeys" = true
WHERE NOT "hasFileKeys" AND ("isEncrypted" OR "encryptionDisabledAt" IS NOT NULL);
