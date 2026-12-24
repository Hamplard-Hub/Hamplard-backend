-- Issue #595: partition analytics_events by month (RANGE on occurredAt).
--
-- Strategy: rename the existing heap table to a staging name, create the new
-- partitioned parent, copy data across, then drop the old table.  All in one
-- transaction so the table is never invisible.
--
-- A default partition catches rows whose occurredAt falls outside any declared
-- child partition (e.g. future months before we add them).  Partitions are
-- added automatically by the application or a cron job; the default partition
-- guarantees no insert ever fails because of a missing child.
--
-- Existing named indexes are recreated as LOCAL (partition-aware) indexes on
-- the partitioned table.  Postgres automatically propagates index definitions
-- to every child partition, so partition pruning works for all date-range
-- queries that include an occurredAt predicate.

BEGIN;

-- 1. Rename the existing table so we can copy data out of it.
ALTER TABLE "analytics_events" RENAME TO "analytics_events_old";

-- Drop the indexes on the old table (they will be recreated below).
DROP INDEX IF EXISTS "analytics_events_eventType_idx";
DROP INDEX IF EXISTS "analytics_events_userId_idx";
DROP INDEX IF EXISTS "analytics_events_occurredAt_idx";
DROP INDEX IF EXISTS "analytics_events_eventType_occurredAt_idx";
DROP INDEX IF EXISTS "analytics_events_sessionId_occurredAt_idx";

-- 2. Create the new partitioned parent (identical column set, no data).
CREATE TABLE "analytics_events" (
    "id"         TEXT        NOT NULL,
    "eventType"  TEXT        NOT NULL,
    "userId"     TEXT,
    "sessionId"  TEXT,
    "path"       TEXT,
    "properties" JSONB,
    "userAgent"  TEXT,
    "ipAddress"  TEXT,
    "occurredAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
    "createdAt"  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY ("id", "occurredAt")
) PARTITION BY RANGE ("occurredAt");

-- 3. Default partition: holds any rows outside the declared monthly partitions.
CREATE TABLE "analytics_events_default"
    PARTITION OF "analytics_events" DEFAULT;

-- 4. Seed partitions covering Jan 2026 – Dec 2027 (adjust as the platform grows).
CREATE TABLE "analytics_events_y2026m01" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
CREATE TABLE "analytics_events_y2026m02" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-02-01') TO ('2026-03-01');
CREATE TABLE "analytics_events_y2026m03" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');
CREATE TABLE "analytics_events_y2026m04" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-04-01') TO ('2026-05-01');
CREATE TABLE "analytics_events_y2026m05" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-05-01') TO ('2026-06-01');
CREATE TABLE "analytics_events_y2026m06" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-06-01') TO ('2026-07-01');
CREATE TABLE "analytics_events_y2026m07" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-07-01') TO ('2026-08-01');
CREATE TABLE "analytics_events_y2026m08" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
CREATE TABLE "analytics_events_y2026m09" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
CREATE TABLE "analytics_events_y2026m10" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-10-01') TO ('2026-11-01');
CREATE TABLE "analytics_events_y2026m11" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
CREATE TABLE "analytics_events_y2026m12" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE TABLE "analytics_events_y2027m01" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE TABLE "analytics_events_y2027m02" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-02-01') TO ('2027-03-01');
CREATE TABLE "analytics_events_y2027m03" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-03-01') TO ('2027-04-01');
CREATE TABLE "analytics_events_y2027m04" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-04-01') TO ('2027-05-01');
CREATE TABLE "analytics_events_y2027m05" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-05-01') TO ('2027-06-01');
CREATE TABLE "analytics_events_y2027m06" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-06-01') TO ('2027-07-01');
CREATE TABLE "analytics_events_y2027m07" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-07-01') TO ('2027-08-01');
CREATE TABLE "analytics_events_y2027m08" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-08-01') TO ('2027-09-01');
CREATE TABLE "analytics_events_y2027m09" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-09-01') TO ('2027-10-01');
CREATE TABLE "analytics_events_y2027m10" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-10-01') TO ('2027-11-01');
CREATE TABLE "analytics_events_y2027m11" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-11-01') TO ('2027-12-01');
CREATE TABLE "analytics_events_y2027m12" PARTITION OF "analytics_events"
    FOR VALUES FROM ('2027-12-01') TO ('2028-01-01');

-- 5. Recreate indexes on the partitioned parent.
--    Postgres propagates these to every child partition automatically.
CREATE INDEX "analytics_events_eventType_idx"
    ON "analytics_events" ("eventType");
CREATE INDEX "analytics_events_userId_idx"
    ON "analytics_events" ("userId");
CREATE INDEX "analytics_events_occurredAt_idx"
    ON "analytics_events" ("occurredAt");
CREATE INDEX "analytics_events_eventType_occurredAt_idx"
    ON "analytics_events" ("eventType", "occurredAt");
CREATE INDEX "analytics_events_sessionId_occurredAt_idx"
    ON "analytics_events" ("sessionId", "occurredAt");

-- 6. Migrate existing rows into the partitioned table.
INSERT INTO "analytics_events"
SELECT * FROM "analytics_events_old";

-- 7. Drop the old heap table.
DROP TABLE "analytics_events_old";

COMMIT;
