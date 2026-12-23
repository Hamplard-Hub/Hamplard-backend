-- Issue #499: multiple downloadable resources per lesson.
-- CreateTable
CREATE TABLE "lesson_resources" (
    "id" TEXT NOT NULL,
    "lessonId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "fileName" TEXT,
    "size" INTEGER,
    "type" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lesson_resources_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lesson_resources_lessonId_createdAt_idx" ON "lesson_resources"("lessonId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "lesson_resources_lessonId_url_key" ON "lesson_resources"("lessonId", "url");

-- AddForeignKey
ALTER TABLE "lesson_resources" ADD CONSTRAINT "lesson_resources_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: copy each existing non-empty lessons."resourceUrl" into lesson_resources.
-- lessons."resourceUrl" is left untouched (compatibility); no files are touched.
-- Idempotent: the (lessonId, url) unique key skips anything already present.
-- size/type stay NULL because the legacy value never recorded them.
INSERT INTO "lesson_resources" ("id", "lessonId", "title", "url", "fileName", "createdAt")
SELECT
    gen_random_uuid()::text,
    l."id",
    left(COALESCE(NULLIF(regexp_replace(regexp_replace(btrim(l."resourceUrl"), '[?#].*$', ''), '^.*/', ''), ''), 'Lesson resource'), 255),
    btrim(l."resourceUrl"),
    NULLIF(regexp_replace(regexp_replace(btrim(l."resourceUrl"), '[?#].*$', ''), '^.*/', ''), ''),
    l."updatedAt"
FROM "lessons" l
WHERE l."resourceUrl" IS NOT NULL
  AND btrim(l."resourceUrl") <> ''
ON CONFLICT ("lessonId", "url") DO NOTHING;
