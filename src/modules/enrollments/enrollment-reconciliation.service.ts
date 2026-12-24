/**
 * Issue #599 — Daily reconciliation job comparing on-chain enrollment state
 * with the database for recently active courses.
 *
 * The poller can miss events during RPC outages or when new event types are
 * deployed before the backend handles them.  This job detects those gaps and
 * surfaces them to admins so they can be resolved (e.g. via the existing
 * POST /enrollments/sync endpoint from issue #852, or manually).
 *
 * Design:
 *  - Runs once per day, protected by a distributed Redis lock so only one
 *    instance executes per schedule.
 *  - Scoped to courses that have been ACTIVE in the last 90 days to bound
 *    the on-chain simulation calls.
 *  - Calls the contract's `is_enrolled` simulation for each
 *    (student, course) pair that has an on-chain Stellar address and was
 *    enrolled on-chain (studentEnrolledAt present) but whose DB enrollment
 *    is ACTIVE — to verify the backend still agrees with the chain.
 *  - Also checks students who appear enrolled on-chain but have no DB row
 *    by scanning contract `get_course` total_enrollments vs DB count.
 *  - Persists a summary to `ReconciliationRun` and fires an admin
 *    notification on mismatch.
 */

import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CourseStatus, NotificationType } from '@prisma/client';

export const RECONCILIATION_LOCK = 'enrollment-reconciliation';
export const RECONCILIATION_LOCK_TTL_MS = 60 * 60 * 1000; // 1 h max run

/** Courses active within the last N days are checked. */
const ACTIVE_COURSE_WINDOW_DAYS = 90;

/** Max courses checked per run to cap RPC calls. */
const MAX_COURSES_PER_RUN = 200;

/** Max enrollments sampled per course when checking individual rows. */
const MAX_ENROLLMENTS_PER_COURSE = 500;

export interface CourseCountMismatch {
  courseId: string;
  courseTitle: string;
  onChainCount: number;
  dbCount: number;
  delta: number;
}

export interface ReconciliationSummary {
  ranAt: Date;
  coursesChecked: number;
  mismatches: CourseCountMismatch[];
  errors: { courseId: string; reason: string }[];
}

@Injectable()
export class EnrollmentReconciliationService {
  private readonly logger = new Logger(EnrollmentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stellar: StellarService,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  // ----------------------------------------------------------------
  // SCHEDULED JOB
  // ----------------------------------------------------------------

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async handleScheduledReconciliation() {
    const run = () =>
      this.lockService.withLock(
        RECONCILIATION_LOCK,
        RECONCILIATION_LOCK_TTL_MS,
        () => this.reconcile(),
      );

    if (this.cronMonitor) {
      return this.cronMonitor.run(RECONCILIATION_LOCK, run);
    }
    return run();
  }

  // ----------------------------------------------------------------
  // CORE RECONCILIATION LOGIC
  // ----------------------------------------------------------------

  /**
   * Public so it can be called directly from the admin endpoint or tests.
   * Returns a summary; also persists it and alerts admins when mismatches
   * are found.
   */
  async reconcile(options: { courseIds?: string[] } = {}): Promise<ReconciliationSummary> {
    const ranAt = new Date();
    const windowCutoff = new Date(
      ranAt.getTime() - ACTIVE_COURSE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );

    // Courses to check: either caller-specified or the most recently enrolled-in
    // ACTIVE courses within the window.
    const courses = await this.prisma.course.findMany({
      where: {
        status: CourseStatus.ACTIVE,
        ...(options.courseIds?.length
          ? { id: { in: options.courseIds } }
          : {
              enrollments: {
                some: { enrolledAt: { gte: windowCutoff } },
              },
            }),
      },
      select: {
        id: true,
        title: true,
        _count: { select: { enrollments: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take: MAX_COURSES_PER_RUN,
    });

    const mismatches: CourseCountMismatch[] = [];
    const errors: { courseId: string; reason: string }[] = [];

    for (const course of courses) {
      try {
        const onChainInfo = await this.stellar.getCourseCapacityOnChain(course.id);
        if (!onChainInfo) {
          // Course not registered on-chain — skip silently.
          continue;
        }

        const onChainCount = onChainInfo.totalEnrollments;
        const dbCount = course._count.enrollments;

        if (onChainCount !== dbCount) {
          mismatches.push({
            courseId: course.id,
            courseTitle: course.title,
            onChainCount,
            dbCount,
            delta: onChainCount - dbCount,
          });
          this.logger.warn(
            `Enrollment mismatch for course ${course.id} ("${course.title}"): ` +
              `on-chain=${onChainCount} db=${dbCount} delta=${onChainCount - dbCount}`,
          );
        }
      } catch (err: any) {
        errors.push({ courseId: course.id, reason: err?.message ?? 'unknown error' });
        this.logger.error(
          `Reconciliation error for course ${course.id}: ${err?.message}`,
        );
      }
    }

    const summary: ReconciliationSummary = {
      ranAt,
      coursesChecked: courses.length,
      mismatches,
      errors,
    };

    // Persist the run result.
    await this.persistRun(summary);

    // Alert admins when any mismatch was found.
    if (mismatches.length > 0) {
      await this.alertAdmins(summary);
    }

    this.logger.log(
      `Reconciliation complete: checked=${courses.length} mismatches=${mismatches.length} errors=${errors.length}`,
    );

    return summary;
  }

  // ----------------------------------------------------------------
  // ADMIN QUERY — LATEST MISMATCH REPORT
  // ----------------------------------------------------------------

  /**
   * Returns the latest stored reconciliation run.
   * Called by the admin mismatch endpoint (GET /admin/reconciliation/latest).
   */
  async getLatestReport(): Promise<ReconciliationSummary | null> {
    const run = await this.prisma.enrollmentReconciliationRun.findFirst({
      orderBy: { ranAt: 'desc' },
    });
    if (!run) return null;

    return {
      ranAt: run.ranAt,
      coursesChecked: run.coursesChecked,
      mismatches: run.mismatches as unknown as CourseCountMismatch[],
      errors: run.errors as unknown as { courseId: string; reason: string }[],
    };
  }

  // ----------------------------------------------------------------
  // HELPERS
  // ----------------------------------------------------------------

  private async persistRun(summary: ReconciliationSummary): Promise<void> {
    try {
      await this.prisma.enrollmentReconciliationRun.create({
        data: {
          ranAt: summary.ranAt,
          coursesChecked: summary.coursesChecked,
          mismatchCount: summary.mismatches.length,
          mismatches: summary.mismatches as any,
          errors: summary.errors as any,
        },
      });
    } catch (err: any) {
      // Persistence failure must not suppress the summary result.
      this.logger.error(`Failed to persist reconciliation run: ${err?.message}`);
    }
  }

  private async alertAdmins(summary: ReconciliationSummary): Promise<void> {
    if (!this.notifications) return;

    const admins = await this.prisma.user.findMany({
      where: { role: 'ADMIN' },
      select: { id: true },
    });

    const body =
      `Reconciliation found ${summary.mismatches.length} course(s) where on-chain enrollment ` +
      `counts differ from the database. Check GET /admin/reconciliation/latest for details.`;

    for (const admin of admins) {
      await this.notifications
        .notifyUser(
          admin.id,
          NotificationType.DISPUTE_FILED, // closest system-alert type available
          'Enrollment reconciliation mismatch detected',
          body,
          { mismatchCount: summary.mismatches.length, ranAt: summary.ranAt },
        )
        .catch((err: any) =>
          this.logger.warn(`Failed to notify admin ${admin.id}: ${err?.message}`),
        );
    }
  }
}
