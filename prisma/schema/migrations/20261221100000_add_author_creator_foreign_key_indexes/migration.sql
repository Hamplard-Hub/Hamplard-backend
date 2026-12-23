-- Add indexes for frequently filtered author/creator and invoice foreign keys.
-- Session-scoped analytics queries filter by sessionId and sort/filter by occurredAt.
CREATE INDEX CONCURRENTLY "analytics_events_sessionId_occurredAt_idx"
    ON "analytics_events"("sessionId", "occurredAt");

CREATE INDEX "questions_authorId_idx" ON "questions"("authorId");
CREATE INDEX "answers_authorId_idx" ON "answers"("authorId");
CREATE INDEX "announcements_createdById_idx" ON "announcements"("createdById");
CREATE INDEX "certificate_templates_createdById_idx" ON "certificate_templates"("createdById");
CREATE INDEX "invoices_courseId_idx" ON "invoices"("courseId");
