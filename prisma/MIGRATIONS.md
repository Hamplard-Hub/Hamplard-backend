# Database migrations

Migrations live in `prisma/migrations/` and are applied with `npx prisma migrate deploy`. CI applies every migration to an empty Postgres database on each push, so the whole history must work from scratch.

## Rules for new migrations

- Create migrations with `npx prisma migrate dev --name <snake_case_name>`, which names the folder `<YYYYMMDDHHMMSS>_<name>`.
- Every folder needs its **own** timestamp. If two branches produce the same one, bump yours by a second before merging. CI runs `node scripts/check-migration-timestamps.js` and fails on duplicates or malformed names.
- Never edit a migration that has been merged. Add a new one instead.
- Write Postgres SQL: double quotes for identifiers, never backticks.

## Upgrading an existing database (issues #466 and #467)

The migration history was repaired in one change. A database that was migrated before that change needs these one-time steps, in order. They were tested against a database created from the previous history.

**1. Rename migrations recorded under their old folder names (#467).**

```bash
npx prisma db execute --file prisma/scripts/rename-migrations-467.sql --schema prisma/schema.prisma
```

The script renames rows in `_prisma_migrations` and is safe to run more than once. Without it, Prisma treats the renamed folders as new and tries to apply them again.

| Old name | New name |
| --- | --- |
| `20241201_audit_actions_and_enrollment_fee` | `20261119000000_audit_actions_and_enrollment_fee` |
| `20260729120000_add_notification_features` | `20260729120001_add_notification_features` |
| `20260825000000_add_lesson_thumbnail_url` | `20260825000001_add_lesson_thumbnail_url` |
| `20260827000000_add_event_poller_checkpoint` | `20260827000001_add_event_poller_checkpoint` |
| `20260827000000_add_feature_flags_and_cron_jobs` | `20260827000002_add_feature_flags_and_cron_jobs` |
| `20260827000000_add_refresh_tokens` | `20260827000003_add_refresh_tokens` |
| `20260831000000_add_sessions` | `20260831000001_add_sessions` |
| `20260831000000_add_two_factor_auth` | `20260831000002_add_two_factor_auth` |
| `20260925000000_add_gamification_badges` | `20260925000001_add_gamification_badges` |
| `20261017000000_add_lesson_quiz_attempt_policy` | `20261017000001_add_lesson_quiz_attempt_policy` |
| `20261124000000_add_checkout_quotes` | `20261124000001_add_checkout_quotes` |
| `20261124000000_add_enrollment_pricing_snapshot` | `20261124000002_add_enrollment_pricing_snapshot` |
| `20261124000000_link_sessions_to_refresh_token_family` | `20261124000003_link_sessions_to_refresh_token_family` |
| `20261125000000_add_course_rejection_reason` | `20261125000001_add_course_rejection_reason` |
| `20261125000000_unique_active_verified_phone` | `20261125000002_unique_active_verified_phone` |

Within each timestamp the order is unchanged: folders that shared a timestamp were already applied alphabetically, and the new names keep that order. `20241201_audit_actions_and_enrollment_fee` was committed on 2026-11-19 and depends on `enrollments`, which is created in October 2026, so it now sits at that date.

**2. Mark the baseline as applied (#466).**

```bash
npx prisma migrate resolve --applied 20260729000000_baseline
```

`20260729000000_baseline` creates the core tables that existed before the project used migrations. An existing database already has them, so it must be marked as applied rather than run.

**3. Apply the rest.**

```bash
npx prisma migrate deploy
```

This applies `20261018223542_reconcile_enrollment_tables`. Every statement in it is guarded, so it changes nothing on a database whose tables already match `schema.prisma`.

Check the result with `npx prisma migrate status`.

### If a migration is recorded as failed

`20260924000000_add_assignment_submission_status_index` used MySQL backticks and could not run on Postgres, so a database may have it recorded as failed. Mark it rolled back and deploy again:

```bash
npx prisma migrate resolve --rolled-back 20260924000000_add_assignment_submission_status_index
npx prisma migrate deploy
```

The same applies to `20261124000002_add_enrollment_pricing_snapshot` if it failed with `column "listPrice" of relation "enrollments" already exists`.

## What changed in the history

- **Baseline** (`20260729000000_baseline`): creates the pre-migration schema. It is generated from `schema.prisma`, minus every table, column, enum value, index and foreign key that a later migration creates.
- **Renames**: see the table above.
- **`20260924000000_add_assignment_submission_status_index`**: backticks replaced with double quotes.
- **`20261124000002_add_enrollment_pricing_snapshot`**: `ADD COLUMN IF NOT EXISTS`, because `listPrice` and `taxAmount` are also added by `20261124000001_add_checkout_quotes`, which was written in parallel.
- **`20261018223542_reconcile_enrollment_tables`** (new): the hand-written `20261018223541_add_enrollments_payments_models` created `enrollment_lesson_unlocks.unlockedAt` (the schema uses `unlockAt`), omitted five columns, and created `enrollments.status` as `TEXT` instead of the `EnrollmentStatus` enum. Later migrations rely on the schema's version.
- **`migration_lock.toml`**: records the provider (`postgresql`).

Editing two applied migrations changes their checksums. `prisma migrate deploy` does not reject that. `prisma migrate dev` on a local database may ask to reset it, which is fine for development data only.

## Known differences from `schema.prisma`

A database built only from migrations still differs slightly from `schema.prisma`. These differences predate the repair and are left for a follow-up migration:

- `ON DELETE` rules on the foreign keys of `enrollments`, `payments`, `bundle_enrollments`, `enrollment_lesson_unlocks` and the tables that reference `enrollments`; and `sessions_userId_fkey`.
- `DECIMAL(19,2)` instead of `DECIMAL(65,30)` for `amountPaid` on `enrollments`, `payments` and `bundle_enrollments`.
- `data_export_jobs.status` is `TEXT` instead of the `DataExportJobStatus` enum.
- Index differences on `enrollments`, `bundle_enrollments`, `enrollment_lesson_unlocks` and `data_export_jobs`.

To see the current list against a migrated database:

```bash
npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script
```
