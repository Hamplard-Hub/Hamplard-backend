import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  ExpiryReminderStage,
  ExpiryReminderStatus,
  EnrollmentStatus,
  NotificationType,
} from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';

const DAY_MS = 24 * 60 * 60 * 1000;

export const REMINDER_LOCK_NAME = 'enrollment-expiry-reminders';
/** Cron lock TTL; the run is short, the TTL only bounds a crashed holder. */
export const REMINDER_LOCK_TTL_MS = 10 * 60 * 1000;
/** A PROCESSING claim older than this is considered abandoned (worker crash). */
export const CLAIM_LEASE_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
const BATCH_SIZE = 500;

/** Reminder stages with the lead time they fire at. Ordered nearest-first. */
export const REMINDER_STAGES: ReadonlyArray<{ stage: ExpiryReminderStage; leadMs: number }> = [
  { stage: ExpiryReminderStage.ONE_DAY, leadMs: 1 * DAY_MS },
  { stage: ExpiryReminderStage.SEVEN_DAYS, leadMs: 7 * DAY_MS },
];

/**
 * Pure helper: which reminder stage is due for an enrollment expiring at
 * `expiresAt`, or null. A stage is due once its lead time has been reached and
 * the enrollment has not yet expired. The nearest applicable stage wins so a
 * student first seen 20h before expiry gets the 1-day notice, not a stale
 * "7 days" one.
 */
export function dueStage(
  expiresAt: Date | null | undefined,
  now: Date,
): ExpiryReminderStage | null {
  if (!expiresAt) return null;
  const expiry = expiresAt.getTime();
  if (Number.isNaN(expiry)) return null;
  const remaining = expiry - now.getTime();
  if (remaining <= 0) return null;
  for (const { stage, leadMs } of REMINDER_STAGES) {
    if (remaining <= leadMs) return stage;
  }
  return null;
}

@Injectable()
export class EnrollmentExpiryRemindersService {
  private readonly logger = new Logger(EnrollmentExpiryRemindersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async handleExpiryReminders() {
    const run = () =>
      this.lockService.withLock(REMINDER_LOCK_NAME, REMINDER_LOCK_TTL_MS, () =>
        this.sendDueReminders(),
      );
    if (this.cronMonitor) {
      return this.cronMonitor.run(REMINDER_LOCK_NAME, run);
    }
    return run();
  }

  async sendDueReminders(now: Date = new Date()) {
    const summary = { scanned: 0, sent: 0, skipped: 0, failed: 0, alreadyHandled: 0 };

    // Only ACTIVE enrollments whose (known) expiry lies within the widest
    // window. Unknown expiry (NULL) never matches `lte`/`gt`.
    const enrollments = await this.prisma.enrollment.findMany({
      where: {
        status: EnrollmentStatus.ACTIVE,
        expiresAt: {
          gt: now,
          lte: new Date(now.getTime() + REMINDER_STAGES[REMINDER_STAGES.length - 1].leadMs),
        },
      },
      orderBy: { expiresAt: 'asc' },
      take: BATCH_SIZE,
      select: {
        id: true,
        studentId: true,
        courseId: true,
        expiresAt: true,
        course: { select: { title: true } },
      },
    });

    for (const enrollment of enrollments) {
      summary.scanned++;
      const stage = dueStage(enrollment.expiresAt, now);
      if (!stage) continue;

      try {
        const claimed = await this.claim(enrollment.id, stage, now);
        if (!claimed) {
          summary.alreadyHandled++;
          continue;
        }
        const outcome = await this.deliver(enrollment, stage);
        summary[outcome]++;
      } catch (err: any) {
        summary.failed++;
        this.logger.error(
          `Expiry reminder ${stage} for enrollment ${enrollment.id} failed: ${err?.message}`,
        );
      }
    }

    this.logger.log(`Enrollment expiry reminders: ${JSON.stringify(summary)}`);
    return summary;
  }

  /**
   * Atomically claims (enrollment, stage). Exactly one caller can win:
   *  1. first claim: INSERT guarded by the unique key (skipDuplicates);
   *  2. retry: conditional UPDATE of a FAILED row (attempts left) or a
   *     PROCESSING row whose lease expired. SENT/SKIPPED rows never match.
   */
  private async claim(enrollmentId: string, stage: ExpiryReminderStage, now: Date) {
    const inserted = await this.prisma.enrollmentExpiryReminder.createMany({
      data: [
        {
          enrollmentId,
          stage,
          status: ExpiryReminderStatus.PROCESSING,
          attempts: 1,
          claimedAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 1) return true;

    const reclaimed = await this.prisma.enrollmentExpiryReminder.updateMany({
      where: {
        enrollmentId,
        stage,
        attempts: { lt: MAX_ATTEMPTS },
        OR: [
          { status: ExpiryReminderStatus.FAILED },
          {
            status: ExpiryReminderStatus.PROCESSING,
            claimedAt: { lt: new Date(now.getTime() - CLAIM_LEASE_MS) },
          },
        ],
      },
      data: {
        status: ExpiryReminderStatus.PROCESSING,
        claimedAt: now,
        attempts: { increment: 1 },
      },
    });
    return reclaimed.count === 1;
  }

  private async deliver(
    enrollment: {
      id: string;
      studentId: string;
      courseId: string;
      expiresAt: Date | null;
      course: { title: string };
    },
    stage: ExpiryReminderStage,
  ): Promise<'sent' | 'skipped' | 'failed'> {
    const where = { enrollmentId_stage: { enrollmentId: enrollment.id, stage } };

    // Respect preferences: a user who disabled every channel for this type
    // gets nothing. Per-channel choices are enforced inside notifyUser.
    const pref = await this.prisma.notificationPreference.findUnique({
      where: {
        userId_type: {
          userId: enrollment.studentId,
          type: NotificationType.ENROLLMENT_EXPIRY_REMINDER,
        },
      },
    });
    if (pref && !pref.email && !pref.push && !pref.inApp) {
      await this.prisma.enrollmentExpiryReminder.update({
        where,
        data: { status: ExpiryReminderStatus.SKIPPED },
      });
      return 'skipped';
    }

    const days = stage === ExpiryReminderStage.SEVEN_DAYS ? 7 : 1;
    let accepted: unknown;
    let error: string | null = null;
    try {
      // notifyUser swallows its own errors and returns undefined on failure,
      // so only a truthy result counts as accepted.
      accepted = await this.notifications.notifyUser(
        enrollment.studentId,
        NotificationType.ENROLLMENT_EXPIRY_REMINDER,
        `Your access to "${enrollment.course.title}" expires in ${days} ${days === 1 ? 'day' : 'days'}`,
        `Your enrollment in "${enrollment.course.title}" expires on ${enrollment.expiresAt!.toISOString()}.`,
        {
          enrollmentId: enrollment.id,
          courseId: enrollment.courseId,
          expiresAt: enrollment.expiresAt,
          stage,
        },
      );
    } catch (err: any) {
      error = err?.message ?? 'notification error';
    }

    if (!accepted) {
      await this.prisma.enrollmentExpiryReminder.update({
        where,
        data: {
          status: ExpiryReminderStatus.FAILED,
          lastError: (error ?? 'notification not accepted').slice(0, 500),
        },
      });
      return 'failed';
    }

    await this.prisma.enrollmentExpiryReminder.update({
      where,
      data: { status: ExpiryReminderStatus.SENT, sentAt: new Date(), lastError: null },
    });
    return 'sent';
  }
}
