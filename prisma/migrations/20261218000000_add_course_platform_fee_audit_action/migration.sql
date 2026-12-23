-- Issue #476: admins can override a course's platform fee; record it in the audit log.

-- AlterEnum: AuditAction — add COURSE_PLATFORM_FEE_CHANGED
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'COURSE_PLATFORM_FEE_CHANGED';
