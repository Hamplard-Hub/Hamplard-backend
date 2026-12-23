import { ShutdownAwareCron } from '../../common/shutdown/shutdown-aware-cron';
import { Injectable, NotFoundException, ForbiddenException, Logger, BadRequestException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import { QueueService } from '../../common/queue/queue.service';
import { NotificationType, UserRole } from '@prisma/client';
import { ConfigureCourseDripDto } from './dto/configure-course-drip.dto';
import { ConfigureLessonDripDto } from './dto/configure-lesson-drip.dto';

export { ConfigureCourseDripDto } from './dto/configure-course-drip.dto';
export { ConfigureLessonDripDto } from './dto/configure-lesson-drip.dto';

export const DRIP_RESYNC_JOB = 'drip-resync';
const MAX_NOTIFICATION_ATTEMPTS = 5;
const NOTIFICATION_BATCH_SIZE = 100;
const MAX_NOTIFICATION_BATCHES_PER_TICK = 50;
const DRIP_RESYNC_BATCH_SIZE = 500;

@Injectable()
export class DripScheduleService extends ShutdownAwareCron {
  private readonly logger = new Logger(DripScheduleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
    @Optional() private readonly queueService?: QueueService,
  ) {
    super();
  }

  /**
   * Configure drip schedule pacing for a course (Instructor / Admin).
   */
  async configureCourseDrip(
    courseId: string,
    instructorIdOrAddress: string,
    dto: ConfigureCourseDripDto,
  ) {
    await this.assertCourseOwnership(courseId, instructorIdOrAddress);

    const config = await this.prisma.courseDripConfig.upsert({
      where: { courseId },
      update: {
        enabled: dto.enabled,
        dripIntervalDays: dto.dripIntervalDays ?? 1,
      },
      create: {
        courseId,
        enabled: dto.enabled,
        dripIntervalDays: dto.dripIntervalDays ?? 1,
      },
    });

    // Re-sync unlock schedules for all active enrollments in the background (#462)
    await this.enqueueDripResync(courseId);

    return config;
  }

  /**
   * Configure specific drip delay or unlock date for a lesson (Instructor / Admin).
   */
  async configureLessonDrip(
    lessonId: string,
    instructorIdOrAddress: string,
    dto: ConfigureLessonDripDto,
  ) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: { module: true },
    });
    if (!lesson) throw new NotFoundException(`Lesson ${lessonId} not found`);

    await this.assertCourseOwnership(lesson.module.courseId, instructorIdOrAddress);

    const unlockDateParsed = dto.unlockDate ? new Date(dto.unlockDate) : null;
    if (unlockDateParsed && Number.isNaN(unlockDateParsed.getTime())) {
      throw new BadRequestException('unlockDate must be a valid ISO date string');
    }

    const config = await this.prisma.lessonDripConfig.upsert({
      where: { lessonId },
      update: {
        delayDays: dto.delayDays ?? 0,
        unlockDate: unlockDateParsed,
      },
      create: {
        lessonId,
        delayDays: dto.delayDays ?? 0,
        unlockDate: unlockDateParsed,
      },
    });

    // Re-sync unlock schedules for active enrollments in the background (#462)
    await this.enqueueDripResync(lesson.module.courseId);

    return config;
  }

  /**
   * Get drip configuration for a course and its lessons.
   */
  async getCourseDripConfig(courseId: string) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: {
        dripConfig: true,
        modules: {
          orderBy: { position: 'asc' },
          include: {
            lessons: {
              orderBy: { position: 'asc' },
              include: { dripConfig: true },
            },
          },
        },
      },
    });

    if (!course) throw new NotFoundException(`Course ${courseId} not found`);

    return course;
  }

  /**
   * Calculates and synchronizes lesson unlock timestamps for a given enrollment.
   */
  async calculateAndSyncUnlockSchedule(enrollmentId: string) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: {
          include: {
            dripConfig: true,
            modules: {
              orderBy: { position: 'asc' },
              include: {
                lessons: {
                  orderBy: { position: 'asc' },
                  include: { dripConfig: true },
                },
              },
            },
          },
        },
        dripUnlocks: true,
      },
    });

    if (!enrollment) throw new NotFoundException(`Enrollment ${enrollmentId} not found`);

    const existingMap = new Map(enrollment.dripUnlocks.map((u) => [u.lessonId, u]));
    const dripConfig = enrollment.course.dripConfig;
    const isDripEnabled = dripConfig?.enabled ?? false;
    const intervalDays = dripConfig?.dripIntervalDays ?? 1;

    const allLessons = enrollment.course.modules.flatMap((m) => m.lessons);
    const enrolledAtTime = enrollment.enrolledAt.getTime();

    for (let index = 0; index < allLessons.length; index++) {
      const lesson = allLessons[index];
      const existingUnlock = existingMap.get(lesson.id);

      // Preserve existing manual instructor overrides
      if (existingUnlock?.isOverridden) {
        continue;
      }

      let unlockAt: Date;

      if (!isDripEnabled) {
        // Immediate unlock if drip is disabled.
        // Mark as already notified so the unlock cron does not spam
        // every lesson in a non-drip course right after enrollment (#266).
        unlockAt = enrollment.enrolledAt;
      } else {
        const lessonDrip = lesson.dripConfig;
        if (lessonDrip?.unlockDate) {
          unlockAt = new Date(lessonDrip.unlockDate);
        } else if (lessonDrip && lessonDrip.delayDays > 0) {
          unlockAt = new Date(enrolledAtTime + lessonDrip.delayDays * 24 * 60 * 60 * 1000);
        } else {
          // Automatic sequential pacing: unlock after (index * intervalDays) days
          unlockAt = new Date(enrolledAtTime + index * intervalDays * 24 * 60 * 60 * 1000);
        }
      }

      await this.prisma.enrollmentLessonUnlock.upsert({
        where: {
          enrollmentId_lessonId: { enrollmentId, lessonId: lesson.id },
        },
        update: isDripEnabled
          ? { unlockAt }
          : { unlockAt, notifiedAt: existingUnlock?.notifiedAt ?? new Date() },
        create: {
          enrollmentId,
          lessonId: lesson.id,
          unlockAt,
          ...(!isDripEnabled ? { notifiedAt: new Date() } : {}),
        },
      });
    }
  }

  /**
   * Enqueue a background job that re-syncs unlock schedules for all active
   * enrollments of a course (#462). Falls back to synchronous processing when
   * no queue service is available.
   */
  private async enqueueDripResync(courseId: string) {
    if (this.queueService) {
      await this.queueService.enqueueDripResync(courseId);
      return;
    }

    this.logger.warn(
      `QueueService unavailable; processing drip resync for course ${courseId} synchronously`,
    );
    await this.processDripResyncJob({ courseId });
  }

  /**
   * Background job handler: re-syncs unlock schedules for every active
   * enrollment of a course, batching upserts per enrollment (#462).
   */
  async processDripResyncJob(payload: { courseId: string }) {
    const { courseId } = payload;
    let lastEnrollmentId: string | undefined;
    let processed = 0;

    while (true) {
      const enrollments = await this.prisma.enrollment.findMany({
        where: {
          courseId,
          status: 'ACTIVE',
          ...(lastEnrollmentId ? { id: { gt: lastEnrollmentId } } : {}),
        },
        orderBy: { id: 'asc' },
        select: { id: true },
        take: DRIP_RESYNC_BATCH_SIZE,
      });
      if (enrollments.length === 0) {
        break;
      }

      for (const enrollment of enrollments) {
        try {
          await this.calculateAndSyncUnlockScheduleBatched(enrollment.id);
        } catch (err: any) {
          this.logger.error(
            `Failed to resync drip schedule for enrollment ${enrollment.id}: ${err.message}`,
          );
        }
      }

      processed += enrollments.length;
      lastEnrollmentId = enrollments[enrollments.length - 1].id;
      if (enrollments.length < DRIP_RESYNC_BATCH_SIZE) {
        break;
      }
    }

    return { courseId, processed };
  }

  /**
   * Batched variant of calculateAndSyncUnlockSchedule: performs all upserts for
   * an enrollment in a single transaction instead of one query per lesson (#462).
   */
  async calculateAndSyncUnlockScheduleBatched(enrollmentId: string) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: {
          include: {
            dripConfig: true,
            modules: {
              orderBy: { position: 'asc' },
              include: {
                lessons: {
                  orderBy: { position: 'asc' },
                  include: { dripConfig: true },
                },
              },
            },
          },
        },
        dripUnlocks: true,
      },
    });

    if (!enrollment) throw new NotFoundException(`Enrollment ${enrollmentId} not found`);

    const existingMap = new Map(enrollment.dripUnlocks.map((u) => [u.lessonId, u]));
    const dripConfig = enrollment.course.dripConfig;
    const isDripEnabled = dripConfig?.enabled ?? false;
    const intervalDays = dripConfig?.dripIntervalDays ?? 1;

    const allLessons = enrollment.course.modules.flatMap((m) => m.lessons);
    const enrolledAtTime = enrollment.enrolledAt.getTime();
    const now = new Date();

    const operations = [];

    for (let index = 0; index < allLessons.length; index++) {
      const lesson = allLessons[index];
      const existingUnlock = existingMap.get(lesson.id);

      // Preserve existing manual instructor overrides
      if (existingUnlock?.isOverridden) {
        continue;
      }

      let unlockAt: Date;

      if (!isDripEnabled) {
        unlockAt = enrollment.enrolledAt;
      } else {
        const lessonDrip = lesson.dripConfig;
        if (lessonDrip?.unlockDate) {
          unlockAt = new Date(lessonDrip.unlockDate);
        } else if (lessonDrip && lessonDrip.delayDays > 0) {
          unlockAt = new Date(enrolledAtTime + lessonDrip.delayDays * 24 * 60 * 60 * 1000);
        } else {
          unlockAt = new Date(enrolledAtTime + index * intervalDays * 24 * 60 * 60 * 1000);
        }
      }

      operations.push(
        this.prisma.enrollmentLessonUnlock.upsert({
          where: {
            enrollmentId_lessonId: { enrollmentId, lessonId: lesson.id },
          },
          update: isDripEnabled
            ? { unlockAt }
            : { unlockAt, notifiedAt: existingUnlock?.notifiedAt ?? now },
          create: {
            enrollmentId,
            lessonId: lesson.id,
            unlockAt,
            ...(!isDripEnabled ? { notifiedAt: now } : {}),
          },
        }),
      );
    }

    if (operations.length > 0) {
      await this.prisma.$transaction(operations);
    }
  }

  /**
   * Re-sync unlock schedules for every active enrollment of a course.
   * Called after lessons/modules are deleted or reordered (#330) so
   * sequential pacing follows the new content order.
   */
  async resyncCourseSchedules(courseId: string) {
    await this.enqueueDripResync(courseId);
  }

  /**
   * Validates if a student has access to a lesson based on drip schedule and preview status.
   *
   * The course owner (its instructor) and admins bypass the enrollment and drip
   * checks: instructors are never enrolled in their own courses and admins must
   * be able to review any lesson, including on a PENDING course (#263).
   */
  async validateLessonAccess(
    user: { id: string; stellarAddress?: string | null; role?: string },
    lessonId: string,
  ) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: { module: { include: { course: { include: { instructor: true } } } } },
    });

    if (!lesson) throw new NotFoundException(`Lesson ${lessonId} not found`);

    if (lesson.isFree) {
      return { allowed: true, reason: 'free_preview' };
    }

    // Admins may open any lesson (e.g. reviewing a PENDING course) without enrolling.
    if (user.role === UserRole.ADMIN) {
      return { allowed: true, reason: 'admin' };
    }

    // The course owner is its instructor; they are not enrolled in their own course
    // but must still be able to open its non-free lessons.
    const course = lesson.module.course;
    const isOwner =
      (!!user.stellarAddress && course.instructorAddress === user.stellarAddress) ||
      (!!user.id && (course.instructorAddress === user.id || course.instructor?.id === user.id));

    if (isOwner) {
      return { allowed: true, reason: 'owner' };
    }

    const courseId = lesson.module.courseId;
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { studentId_courseId: { studentId: user.id, courseId } },
      include: {
        dripUnlocks: { where: { lessonId } },
      },
    });

    if (!enrollment) {
      throw new ForbiddenException('You must be enrolled in this course to access this lesson');
    }

    let unlock = enrollment.dripUnlocks[0];
    if (!unlock) {
      await this.calculateAndSyncUnlockSchedule(enrollment.id);
      const rechecked = await this.prisma.enrollmentLessonUnlock.findUnique({
        where: { enrollmentId_lessonId: { enrollmentId: enrollment.id, lessonId } },
      });
      unlock = rechecked;
    }

    const now = new Date();
    if (unlock && (unlock.isOverridden || now >= unlock.unlockAt)) {
      return { allowed: true, unlockAt: unlock.unlockAt };
    }

    const unlockDateStr = unlock?.unlockAt ? unlock.unlockAt.toISOString() : 'a future date';
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Lesson Locked',
      message: `This lesson is scheduled to unlock on ${unlockDateStr}`,
      nextUnlockDate: unlock?.unlockAt ?? null,
    });
  }

  /**
   * Checks if a lesson is unlocked for an enrollment.
   */
  async isLessonUnlocked(enrollmentId: string, lessonId: string): Promise<boolean> {
    const unlock = await this.prisma.enrollmentLessonUnlock.findUnique({
      where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
    });

    if (!unlock) return true; // Default fallback if no schedule record
    return unlock.isOverridden || new Date() >= unlock.unlockAt;
  }

  /**
   * Instructor override for drip pacing on a student enrollment.
   */
  async overrideInstructorDrip(
    instructorIdOrAddress: string,
    enrollmentId: string,
    lessonId?: string,
    overrideUnlockAt?: Date | string,
  ) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: { course: true },
    });

    if (!enrollment) throw new NotFoundException(`Enrollment ${enrollmentId} not found`);

    await this.assertCourseOwnership(enrollment.courseId, instructorIdOrAddress);

    const unlockTime = overrideUnlockAt ? new Date(overrideUnlockAt) : new Date();
    if (Number.isNaN(unlockTime.getTime())) {
      throw new BadRequestException('unlockAt must be a valid ISO date string');
    }

    if (lessonId) {
      const lesson = await this.prisma.lesson.findUnique({
        where: { id: lessonId },
        include: { module: { select: { courseId: true } } },
      });
      if (!lesson) throw new NotFoundException(`Lesson ${lessonId} not found`);
      if (lesson.module.courseId !== enrollment.courseId) {
        throw new BadRequestException('Lesson does not belong to the enrollment course');
      }
      return this.prisma.enrollmentLessonUnlock.upsert({
        where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
        update: {
          isOverridden: true,
          overriddenBy: instructorIdOrAddress,
          unlockAt: unlockTime,
        },
        create: {
          enrollmentId,
          lessonId,
          isOverridden: true,
          overriddenBy: instructorIdOrAddress,
          unlockAt: unlockTime,
        },
      });
    }

    // Bulk override all lessons while keeping each lookup bounded.
    let lastLessonId: string | undefined;
    let count = 0;
    while (true) {
      const lessons = await this.prisma.lesson.findMany({
        where: {
          module: { courseId: enrollment.courseId },
          ...(lastLessonId ? { id: { gt: lastLessonId } } : {}),
        },
        orderBy: { id: 'asc' },
        select: { id: true },
        take: DRIP_RESYNC_BATCH_SIZE,
      });
      if (lessons.length === 0) {
        break;
      }

      for (const lesson of lessons) {
        await this.prisma.enrollmentLessonUnlock.upsert({
          where: { enrollmentId_lessonId: { enrollmentId, lessonId: lesson.id } },
          update: {
            isOverridden: true,
            overriddenBy: instructorIdOrAddress,
            unlockAt: unlockTime,
          },
          create: {
            enrollmentId,
            lessonId: lesson.id,
            isOverridden: true,
            overriddenBy: instructorIdOrAddress,
            unlockAt: unlockTime,
          },
        });
      }

      count += lessons.length;
      lastLessonId = lessons[lessons.length - 1].id;
      if (lessons.length < DRIP_RESYNC_BATCH_SIZE) {
        break;
      }
    }

    return { success: true, count, overrideUnlockAt: unlockTime };
  }

  /**
   * Retrieve a student's full drip schedule and next unlock date for a course.
   */
  async getStudentDripSchedule(studentId: string, courseId: string) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { studentId_courseId: { studentId, courseId } },
      include: {
        course: {
          include: {
            dripConfig: true,
            modules: {
              orderBy: { position: 'asc' },
              include: {
                lessons: {
                  orderBy: { position: 'asc' },
                  select: { id: true, title: true, position: true, isFree: true },
                },
              },
            },
          },
        },
        dripUnlocks: true,
      },
    });

    if (!enrollment) throw new NotFoundException('Enrollment not found');

    const unlockMap = new Map(enrollment.dripUnlocks.map((u) => [u.lessonId, u]));
    const now = new Date();

    let nextUnlockDate: Date | null = null;

    const lessonsSchedule = enrollment.course.modules.flatMap((m) =>
      m.lessons.map((lesson) => {
        const unlock = unlockMap.get(lesson.id);
        const unlockAt = unlock?.unlockAt ?? enrollment.enrolledAt;
        const isUnlocked = lesson.isFree || (unlock?.isOverridden ?? false) || now >= unlockAt;

        if (!isUnlocked && unlockAt > now) {
          if (!nextUnlockDate || unlockAt < nextUnlockDate) {
            nextUnlockDate = unlockAt;
          }
        }

        return {
          lessonId: lesson.id,
          title: lesson.title,
          moduleTitle: m.title,
          isFree: lesson.isFree,
          unlockAt,
          isUnlocked,
          isOverridden: unlock?.isOverridden ?? false,
        };
      }),
    );

    return {
      courseId,
      studentId,
      enrolledAt: enrollment.enrolledAt,
      isDripEnabled: enrollment.course.dripConfig?.enabled ?? false,
      nextUnlockDate,
      schedule: lessonsSchedule,
    };
  }

  /**
   * Cron job that checks for newly unlocked lessons and notifies enrolled students.
   * Issue #578: Use distributed lock to prevent duplicate runs across instances
   */
  @Cron('0 */10 * * * *')
  async notifyNewlyUnlockedLessons() {
    await this.runCron('notifyNewlyUnlockedLessons', async () => {
      const doNotify = async () => {
        return this.lockService.withLock('drip-schedule-notify', 10 * 60 * 1000, async () => {
          const now = new Date();
          let totalProcessed = 0;

          for (let batch = 0; batch < MAX_NOTIFICATION_BATCHES_PER_TICK; batch++) {
            const pendingUnlocks = await this.prisma.enrollmentLessonUnlock.findMany({
              where: {
                unlockAt: { lte: now },
                notifiedAt: null,
                notificationAttempts: { lt: MAX_NOTIFICATION_ATTEMPTS },
              },
              include: {
                enrollment: {
                  select: { studentId: true, enrolledAt: true, course: { select: { title: true } } },
                },
                lesson: { select: { title: true } },
              },
              orderBy: { unlockAt: 'asc' },
              take: NOTIFICATION_BATCH_SIZE,
            });

            if (pendingUnlocks.length === 0) break;

          for (const unlock of pendingUnlocks) {
            totalProcessed++;

            // Skip immediate unlocks from non-drip courses: their unlockAt equals
            // the enrollment date, so they were available from the start (#266).
            if (unlock.unlockAt <= unlock.enrollment.enrolledAt) {
              await this.prisma.enrollmentLessonUnlock.update({
                where: { id: unlock.id },
                data: { notifiedAt: now, notificationAttempts: 0 },
              });
              continue;
            }

            try {
              await this.notifications.notifyUser(
                unlock.enrollment.studentId,
                NotificationType.LESSON_UNLOCKED,
                'New Lesson Unlocked! 🔓',
                `Lesson "${unlock.lesson.title}" in "${unlock.enrollment.course.title}" is now available to learn.`,
                { lessonId: unlock.lessonId, courseTitle: unlock.enrollment.course.title },
              );

              await this.prisma.enrollmentLessonUnlock.update({
                where: { id: unlock.id },
                data: { notifiedAt: now, notificationAttempts: 0 },
              });
            } catch (err: any) {
              const attempts = (unlock.notificationAttempts ?? 0) + 1;
              this.logger.error(
                `Failed to notify student for unlock ${unlock.id} (attempt ${attempts}/${MAX_NOTIFICATION_ATTEMPTS}): ${err.message}`,
              );

              try {
                await this.prisma.enrollmentLessonUnlock.update({
                  where: { id: unlock.id },
                  data: {
                    notificationAttempts: attempts,
                    lastNotificationAttemptAt: now,
                  },
                });
              } catch (updateErr: any) {
                this.logger.error(
                  `Failed to record notification attempt for unlock ${unlock.id}: ${updateErr.message}`,
                );
              }

              if (attempts >= MAX_NOTIFICATION_ATTEMPTS) {
                this.logger.warn(
                  `Skipping unlock ${unlock.id} after ${attempts} failed notification attempts`,
                );
              }
            }
          }

          if (pendingUnlocks.length < NOTIFICATION_BATCH_SIZE) break;
        }

          return { processed: totalProcessed };
        });
      };

      if (this.cronMonitor) {
        return this.cronMonitor.run('drip-notifications', doNotify);
      }
      return doNotify();
      });
  }

  private async assertCourseOwnership(courseId: string, instructorIdOrAddress: string) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });

    if (!course) throw new NotFoundException(`Course ${courseId} not found`);

    const isMatch =
      course.instructorAddress === instructorIdOrAddress ||
      course.instructor?.id === instructorIdOrAddress;

    if (isMatch) return;

    // Admins may manage drip settings for any course (#265).
    const requester = await this.prisma.user.findFirst({
      where: {
        OR: [{ id: instructorIdOrAddress }, { stellarAddress: instructorIdOrAddress }],
      },
      select: { role: true },
    });

    if (requester?.role === UserRole.ADMIN) return;

    throw new ForbiddenException('You do not have permission to manage drip settings for this course');
  }
}
