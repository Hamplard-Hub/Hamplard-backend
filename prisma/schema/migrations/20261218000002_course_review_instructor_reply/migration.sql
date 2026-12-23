-- Add instructor reply fields on course_reviews and REVIEW_REPLY notification type (#485)

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'REVIEW_REPLY';

-- AlterTable
ALTER TABLE "course_reviews"
ADD COLUMN "instructorReply" TEXT,
ADD COLUMN "repliedAt" TIMESTAMP(3),
ADD COLUMN "replyUpdatedAt" TIMESTAMP(3);
