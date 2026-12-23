-- Issue #597: persist the decoded contract event payload version so retries
-- decode with the same layout as the original ingest.
ALTER TABLE "chain_events" ADD COLUMN "eventVersion" INTEGER;
