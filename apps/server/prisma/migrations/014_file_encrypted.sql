-- 014_file_encrypted.sql
-- Marks files that the browser encrypted (GitHub #379). Additive only: a new column
-- with a default, so every existing file stays marked as readable.

ALTER TABLE "File" ADD COLUMN IF NOT EXISTS "encrypted" BOOLEAN NOT NULL DEFAULT false;
