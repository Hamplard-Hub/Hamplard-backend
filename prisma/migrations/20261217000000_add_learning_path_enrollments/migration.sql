-- Students can start a learning path and earn a certificate for finishing it.

-- CreateTable
CREATE TABLE "learning_path_enrollments" (
    "id"          TEXT NOT NULL,
    "studentId"   TEXT NOT NULL,
    "pathId"      TEXT NOT NULL,
    "enrolledAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "learning_path_enrollments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "learning_path_certificates" (
    "id"        TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "pathId"    TEXT,
    "pathTitle" TEXT NOT NULL,
    "issuedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "learning_path_certificates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "learning_path_enrollments_studentId_pathId_key" ON "learning_path_enrollments"("studentId", "pathId");
CREATE INDEX "learning_path_enrollments_studentId_enrolledAt_idx" ON "learning_path_enrollments"("studentId", "enrolledAt");
CREATE INDEX "learning_path_enrollments_pathId_idx" ON "learning_path_enrollments"("pathId");

-- CreateIndex
CREATE UNIQUE INDEX "learning_path_certificates_studentId_pathId_key" ON "learning_path_certificates"("studentId", "pathId");
CREATE INDEX "learning_path_certificates_pathId_idx" ON "learning_path_certificates"("pathId");

-- AddForeignKey
ALTER TABLE "learning_path_enrollments"
    ADD CONSTRAINT "learning_path_enrollments_studentId_fkey"
    FOREIGN KEY ("studentId") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "learning_path_enrollments"
    ADD CONSTRAINT "learning_path_enrollments_pathId_fkey"
    FOREIGN KEY ("pathId") REFERENCES "learning_paths"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "learning_path_certificates"
    ADD CONSTRAINT "learning_path_certificates_studentId_fkey"
    FOREIGN KEY ("studentId") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- A certificate outlives its path.
ALTER TABLE "learning_path_certificates"
    ADD CONSTRAINT "learning_path_certificates_pathId_fkey"
    FOREIGN KEY ("pathId") REFERENCES "learning_paths"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
