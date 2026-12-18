-- Add exam versioning fields so exam edits preserve attempt history (#487)

-- AlterTable
ALTER TABLE "exams"
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "exam_attempts"
ADD COLUMN "examVersion" INTEGER NOT NULL DEFAULT 1;
