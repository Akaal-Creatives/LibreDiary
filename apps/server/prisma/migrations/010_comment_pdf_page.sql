-- 010_comment_pdf_page.sql
-- Page comments on a PDF block (GitHub #185).
-- Additive only: two nullable columns with no default, so existing comments keep every value.

ALTER TABLE "Comment" ADD COLUMN IF NOT EXISTS "fileId" TEXT;
ALTER TABLE "Comment" ADD COLUMN IF NOT EXISTS "pdfPage" INTEGER;

-- A PDF comment names a file and a page from 1; every other comment names neither.
-- Existing rows have both columns null, so they pass.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Comment_pdf_target_check') THEN
    ALTER TABLE "Comment" ADD CONSTRAINT "Comment_pdf_target_check" CHECK (
      ("fileId" IS NULL AND "pdfPage" IS NULL)
      OR ("fileId" IS NOT NULL AND "pdfPage" IS NOT NULL AND "pdfPage" >= 1)
    );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "Comment_pageId_fileId_idx" ON "Comment"("pageId", "fileId");
