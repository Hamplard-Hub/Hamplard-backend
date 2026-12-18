-- Issue #466: bring the tables created by the hand-written
-- 20261018223541_add_enrollments_payments_models migration in line with
-- schema.prisma, so `prisma migrate deploy` works on an empty database.
--
-- Every statement is guarded: on a database whose tables already match the
-- schema (for example one created with `prisma db push`) this is a no-op.

-- enrollment_lesson_unlocks: the schema uses "unlockAt" and drip-notification
-- bookkeeping columns that the original migration did not create.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'enrollment_lesson_unlocks' AND column_name = 'unlockedAt')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'enrollment_lesson_unlocks' AND column_name = 'unlockAt') THEN
    ALTER TABLE "enrollment_lesson_unlocks" RENAME COLUMN "unlockedAt" TO "unlockAt";
  END IF;
END $$;

ALTER TABLE "enrollment_lesson_unlocks"
    ADD COLUMN IF NOT EXISTS "isOverridden" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "overriddenBy" TEXT,
    ADD COLUMN IF NOT EXISTS "notifiedAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "notificationAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "lastNotificationAttemptAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- enrollments.status: the schema uses the EnrollmentStatus enum, the original
-- migration created a TEXT column.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'enrollments'
               AND column_name = 'status' AND data_type = 'text') THEN
    ALTER TABLE "enrollments" ALTER COLUMN "status" DROP DEFAULT;
    ALTER TABLE "enrollments" ALTER COLUMN "status" TYPE "EnrollmentStatus" USING "status"::"EnrollmentStatus";
    ALTER TABLE "enrollments" ALTER COLUMN "status" SET DEFAULT 'ACTIVE';
  END IF;
END $$;
