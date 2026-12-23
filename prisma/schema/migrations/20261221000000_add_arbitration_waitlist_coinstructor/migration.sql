-- Contract event synchronization for issues #634 (arbitration), #635
-- (waitlists) and #636 (co-instructors).

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'WAITLIST_READY';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CO_INSTRUCTOR_INVITED';

-- AlterTable: on-chain arbitration case linkage (#634)
ALTER TABLE "disputes" ADD COLUMN "onChainCaseId"   TEXT;
ALTER TABLE "disputes" ADD COLUMN "onChainCourseId" TEXT;
ALTER TABLE "disputes" ADD COLUMN "onChainCaller"   TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "disputes_onChainCaseId_key" ON "disputes"("onChainCaseId");
CREATE INDEX "disputes_onChainCourseId_onChainCaller_idx"
  ON "disputes"("onChainCourseId", "onChainCaller");

-- CreateEnum
CREATE TYPE "WaitlistStatus" AS ENUM ('WAITING', 'READY', 'LEFT', 'ENROLLED');
CREATE TYPE "CoInstructorStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED');

-- CreateTable
CREATE TABLE "waitlist_entries" (
    "id"         TEXT              NOT NULL,
    "courseId"   TEXT              NOT NULL,
    "studentId"  TEXT              NOT NULL,
    "status"     "WaitlistStatus"  NOT NULL DEFAULT 'WAITING',
    "enqueuedAt" TIMESTAMP(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt"    TIMESTAMP(3),
    "updatedAt"  TIMESTAMP(3)      NOT NULL,

    CONSTRAINT "waitlist_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "waitlist_entries_courseId_studentId_key" ON "waitlist_entries"("courseId", "studentId");
CREATE INDEX "waitlist_entries_courseId_status_enqueuedAt_idx" ON "waitlist_entries"("courseId", "status", "enqueuedAt");

-- AddForeignKey
ALTER TABLE "waitlist_entries"
    ADD CONSTRAINT "waitlist_entries_studentId_fkey"
    FOREIGN KEY ("studentId") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "waitlist_entries"
    ADD CONSTRAINT "waitlist_entries_courseId_fkey"
    FOREIGN KEY ("courseId") REFERENCES "courses"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "co_instructor_invitations" (
    "id"               TEXT                    NOT NULL,
    "courseId"         TEXT                    NOT NULL,
    "inviteeAddress"   TEXT                    NOT NULL,
    "invitedByAddress" TEXT,
    "shareBps"         INTEGER                 NOT NULL,
    "status"           "CoInstructorStatus"    NOT NULL DEFAULT 'PENDING',
    "proposedAt"       TIMESTAMP(3)            NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt"       TIMESTAMP(3),
    "updatedAt"        TIMESTAMP(3)            NOT NULL,

    CONSTRAINT "co_instructor_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "co_instructor_invitations_courseId_inviteeAddress_key" ON "co_instructor_invitations"("courseId", "inviteeAddress");
CREATE INDEX "co_instructor_invitations_inviteeAddress_status_idx" ON "co_instructor_invitations"("inviteeAddress", "status");

-- AddForeignKey
ALTER TABLE "co_instructor_invitations"
    ADD CONSTRAINT "co_instructor_invitations_courseId_fkey"
    FOREIGN KEY ("courseId") REFERENCES "courses"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
