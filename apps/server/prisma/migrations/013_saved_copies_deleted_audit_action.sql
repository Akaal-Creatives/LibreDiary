-- LD-37.2: an admin deletes the saved copies of a workspace that are older than a date
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SAVED_COPIES_DELETED';
