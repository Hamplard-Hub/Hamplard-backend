-- Issue #638: nullable expiry columns (historical rows stay NULL, never back-filled) and per-stage reminder state.
-- CreateEnum
CREATE TYPE "ExpiryReminderStage" AS ENUM ('SEVEN_DAYS', 'ONE_DAY');

-- CreateEnum
CREATE TYPE "ExpiryReminderStatus" AS ENUM ('PROCESSING', 'SENT', 'FAILED', 'SKIPPED');

-- AlterTable
ALTER TABLE "enrollments" ADD COLUMN     "expiresAt" TIMESTAMP(3),
ADD COLUMN     "expiryLedger" INTEGER;

-- CreateTable
CREATE TABLE "enrollment_expiry_reminders" (
    "id" TEXT NOT NULL,
    "enrollmentId" TEXT NOT NULL,
    "stage" "ExpiryReminderStage" NOT NULL,
    "status" "ExpiryReminderStatus" NOT NULL DEFAULT 'PROCESSING',
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "enrollment_expiry_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "enrollment_expiry_reminders_status_claimedAt_idx" ON "enrollment_expiry_reminders"("status", "claimedAt");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_expiry_reminders_enrollmentId_stage_key" ON "enrollment_expiry_reminders"("enrollmentId", "stage");

-- CreateIndex
CREATE INDEX "enrollments_status_expiresAt_idx" ON "enrollments"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "enrollment_expiry_reminders" ADD CONSTRAINT "enrollment_expiry_reminders_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "enrollments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

