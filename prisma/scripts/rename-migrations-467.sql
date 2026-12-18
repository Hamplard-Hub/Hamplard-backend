-- Issue #467: migration folders that shared a timestamp were renamed to unique,
-- ordered timestamps. Run this once on any database that applied migrations
-- under the old names, so Prisma recognises them under the new names instead
-- of trying to apply them again:
--
--   npx prisma db execute --file prisma/scripts/rename-migrations-467.sql --schema prisma/schema.prisma
--
-- Safe to run more than once, and on databases that never saw the old names.
-- The migration contents are unchanged, so the stored checksums still match.

UPDATE "_prisma_migrations" SET "migration_name" = '20261119000000_audit_actions_and_enrollment_fee'        WHERE "migration_name" = '20241201_audit_actions_and_enrollment_fee';
UPDATE "_prisma_migrations" SET "migration_name" = '20260729120001_add_notification_features'               WHERE "migration_name" = '20260729120000_add_notification_features';
UPDATE "_prisma_migrations" SET "migration_name" = '20260825000001_add_lesson_thumbnail_url'                WHERE "migration_name" = '20260825000000_add_lesson_thumbnail_url';
UPDATE "_prisma_migrations" SET "migration_name" = '20260827000001_add_event_poller_checkpoint'             WHERE "migration_name" = '20260827000000_add_event_poller_checkpoint';
UPDATE "_prisma_migrations" SET "migration_name" = '20260827000002_add_feature_flags_and_cron_jobs'         WHERE "migration_name" = '20260827000000_add_feature_flags_and_cron_jobs';
UPDATE "_prisma_migrations" SET "migration_name" = '20260827000003_add_refresh_tokens'                      WHERE "migration_name" = '20260827000000_add_refresh_tokens';
UPDATE "_prisma_migrations" SET "migration_name" = '20260831000001_add_sessions'                            WHERE "migration_name" = '20260831000000_add_sessions';
UPDATE "_prisma_migrations" SET "migration_name" = '20260831000002_add_two_factor_auth'                     WHERE "migration_name" = '20260831000000_add_two_factor_auth';
UPDATE "_prisma_migrations" SET "migration_name" = '20260925000001_add_gamification_badges'                 WHERE "migration_name" = '20260925000000_add_gamification_badges';
UPDATE "_prisma_migrations" SET "migration_name" = '20261017000001_add_lesson_quiz_attempt_policy'          WHERE "migration_name" = '20261017000000_add_lesson_quiz_attempt_policy';
UPDATE "_prisma_migrations" SET "migration_name" = '20261124000001_add_checkout_quotes'                     WHERE "migration_name" = '20261124000000_add_checkout_quotes';
UPDATE "_prisma_migrations" SET "migration_name" = '20261124000002_add_enrollment_pricing_snapshot'         WHERE "migration_name" = '20261124000000_add_enrollment_pricing_snapshot';
UPDATE "_prisma_migrations" SET "migration_name" = '20261124000003_link_sessions_to_refresh_token_family'   WHERE "migration_name" = '20261124000000_link_sessions_to_refresh_token_family';
UPDATE "_prisma_migrations" SET "migration_name" = '20261125000001_add_course_rejection_reason'             WHERE "migration_name" = '20261125000000_add_course_rejection_reason';
UPDATE "_prisma_migrations" SET "migration_name" = '20261125000002_unique_active_verified_phone'            WHERE "migration_name" = '20261125000000_unique_active_verified_phone';
