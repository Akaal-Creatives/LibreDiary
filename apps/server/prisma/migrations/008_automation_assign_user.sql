-- Add ASSIGN_USER to AutomationActionType enum (GitHub #31)
ALTER TYPE "AutomationActionType" ADD VALUE IF NOT EXISTS 'ASSIGN_USER';
