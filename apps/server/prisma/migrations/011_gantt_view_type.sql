-- 011_gantt_view_type.sql
-- Gantt database view (GitHub #32). Additive only: a new ViewType value.
-- Keep this file to this one statement: the runner sends the file as one query,
-- and a new enum value cannot be used in the same transaction that adds it.
ALTER TYPE "ViewType" ADD VALUE IF NOT EXISTS 'GANTT';
