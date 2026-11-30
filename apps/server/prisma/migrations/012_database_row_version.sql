-- 012_database_row_version.sql
-- Row version for offline database editing (GitHub #25). Additive only: a new
-- column with a default, and a trigger. Existing rows keep their cells and get
-- version 0. The trigger bumps the version on every change to "cells", so
-- every writer (API, automations, recurrence, MCP) is covered.

ALTER TABLE "DatabaseRow" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION "DatabaseRow_bump_version"() RETURNS trigger AS $$
BEGIN
  -- Only the trigger sets the version: a value a writer sends is ignored
  IF NEW."cells" IS DISTINCT FROM OLD."cells" THEN
    NEW."version" := OLD."version" + 1;
  ELSE
    NEW."version" := OLD."version";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "DatabaseRow_bump_version" ON "DatabaseRow";
CREATE TRIGGER "DatabaseRow_bump_version"
  BEFORE UPDATE ON "DatabaseRow"
  FOR EACH ROW EXECUTE FUNCTION "DatabaseRow_bump_version"();
