-- 016_content_format.sql
-- Content format 2 (LD-22.1): a workspace whose pages sync as encrypted entries that the
-- server cannot open. Additive only: every existing workspace, page, version and template
-- keeps format 1, and no data changes.

ALTER TABLE "Organization" ADD COLUMN IF NOT EXISTS "contentFormat" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "Page" ADD COLUMN IF NOT EXISTS "yjsFormat" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "PageVersion" ADD COLUMN IF NOT EXISTS "yjsFormat" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "Template" ADD COLUMN IF NOT EXISTS "yjsFormat" INTEGER NOT NULL DEFAULT 1;

-- Only the two known formats: code that reads a state branches on them. The name of a check is
-- unique for its table only: another schema of the database can have the same one.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'Organization_contentFormat_check' AND conrelid = '"Organization"'::regclass) THEN
    ALTER TABLE "Organization" ADD CONSTRAINT "Organization_contentFormat_check"
      CHECK ("contentFormat" IN (1, 2));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'Page_yjsFormat_check' AND conrelid = '"Page"'::regclass) THEN
    ALTER TABLE "Page" ADD CONSTRAINT "Page_yjsFormat_check" CHECK ("yjsFormat" IN (1, 2));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'PageVersion_yjsFormat_check' AND conrelid = '"PageVersion"'::regclass) THEN
    ALTER TABLE "PageVersion" ADD CONSTRAINT "PageVersion_yjsFormat_check"
      CHECK ("yjsFormat" IN (1, 2));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'Template_yjsFormat_check' AND conrelid = '"Template"'::regclass) THEN
    ALTER TABLE "Template" ADD CONSTRAINT "Template_yjsFormat_check" CHECK ("yjsFormat" IN (1, 2));
  END IF;
END $$;
