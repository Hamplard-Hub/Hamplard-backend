# AnalyticsEvent table partitioning design

**Issue:** #595  
**Migration:** `20270102000000_partition_analytics_events_by_month`

## Problem

`analytics_events` receives one row per tracked event and will become the largest table in the database. Without partitioning, date-range queries (dashboard summaries, CSV exports, raw event pagination) must scan or index-scan the full table even when the requested window is a single day or month.

## Decision: Postgres declarative range partitioning by `occurredAt`, monthly granularity

We partition `analytics_events` by `RANGE` on `occurredAt`, with one child partition per calendar month. This is the standard Postgres mechanism for time-series tables and requires no application changes beyond the migration.

**Why not a separate analytics store (ClickHouse, TimescaleDB, etc.)?**

| Factor | Postgres partitioning | Separate store |
|--------|----------------------|----------------|
| Operational complexity | Low — same infra | High — new dependency |
| Application changes | None | New client, dual-write |
| Consistency with other queries | Full | Eventual / none |
| Query performance for our volumes | Sufficient (partition pruning) | Better at 100 M+ rows |
| Time to implement | Days | Weeks |

The table is projected to stay below ~50 M rows for the foreseeable future. Postgres partition pruning is sufficient at that scale. We can re-evaluate if volume exceeds 100 M rows or query latency becomes a problem.

**Why monthly and not weekly or daily?**

Monthly partitions balance management overhead against pruning granularity. Most analytics queries span days to months. Weekly partitions would create 50+ partitions per year with minimal additional pruning benefit; daily partitions (365/year) would generate excessive DDL.

## Schema change

The partitioned table uses `(id, occurredAt)` as the primary key. Postgres requires the partition key to be part of the primary key on a partitioned table. The `id` column remains globally unique by construction (UUID).

Indexes on `eventType`, `userId`, `occurredAt`, `(eventType, occurredAt)`, and `(sessionId, occurredAt)` are defined on the parent table; Postgres propagates them to every child partition automatically.

A **default partition** (`analytics_events_default`) catches rows whose `occurredAt` falls outside declared monthly bounds. This ensures inserts never fail because a future-month partition has not been added yet.

## Partition management

Pre-declared partitions cover January 2026 – December 2027. Add new partitions before the month starts:

```sql
CREATE TABLE "analytics_events_y2028m01"
    PARTITION OF "analytics_events"
    FOR VALUES FROM ('2028-01-01') TO ('2028-02-01');
```

A cron job or migration should add the next month's partition at least one day before it begins. Rows that arrive without a matching partition land in `analytics_events_default` and can be moved with `ALTER TABLE … ATTACH PARTITION` after the month's partition is created.

Old partitions can be detached and archived (or dropped) independently of the rest of the table, without locking it:

```sql
-- Detach without locking writes to other partitions:
ALTER TABLE "analytics_events"
    DETACH PARTITION "analytics_events_y2026m01" CONCURRENTLY;
-- Then archive or drop the detached table as needed.
```

## Partition pruning

Postgres prunes partitions whenever a query includes a filter on `occurredAt` with a constant or stable expression. All existing query paths in `AnalyticsService` already filter on `occurredAt` via `from`/`to` parameters, so they benefit immediately.

Example — the dashboard summary query touches only the relevant month partitions:

```sql
SELECT "eventType", COUNT(*)
FROM   "analytics_events"
WHERE  "occurredAt" >= '2027-01-01'
  AND  "occurredAt" <  '2027-02-01'
GROUP  BY "eventType";
-- Postgres scans only analytics_events_y2027m01
```

Confirm pruning with `EXPLAIN (ANALYZE, BUFFERS)`: the plan should show scans only on the matching child table(s), not the parent or other months.

## Migration approach

The migration (`20270102000000_partition_analytics_events_by_month`) runs inside a single transaction:

1. Rename the existing heap table to `analytics_events_old`.
2. Create the new partitioned parent with the same columns.
3. Create the default partition and all monthly child partitions.
4. Recreate indexes on the parent (propagated automatically to children).
5. `INSERT INTO analytics_events SELECT * FROM analytics_events_old` — copies all existing rows.
6. Drop `analytics_events_old`.

The whole operation is atomic. On failure, Postgres rolls back and the original table is restored under its original name.

**Production note:** The `INSERT … SELECT` in step 5 will lock and copy the full table. On a database with millions of existing rows, run this during a low-traffic window or coordinate a brief maintenance window. For a live migration with zero downtime, consider a phased approach: create the partitioned table under a temporary name, back-fill in batches, then swap with a brief lock.
