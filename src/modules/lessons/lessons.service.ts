// lessons.service.ts
import {
  Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger, Optional,
} from '@nestjs/common';
import { NotificationType, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DripScheduleService } from './drip-schedule.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { SERVER_ANALYTICS_EVENTS } from '../analytics/dto/track-analytics-event.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { CdnService } from '../uploads/cdn.service';
import { CertificatesService } from '../certificates/certificates.service';
import { PathCertificatesService } from '../certificates/path-certificates.service';
import { QueueService } from '../../common/queue/queue.service';
import { presentLessonResource } from './lesson-resource.presenter';

const QUERY_BATCH_SIZE = 500;

@Injectable()
export class LessonsService {
  private readonly logger = new Logger(LessonsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly analytics: AnalyticsService,
    private readonly dripSchedule: DripScheduleService,
    private readonly notifications: NotificationsService,
    private readonly cdn: CdnService,
    @Optional() private readonly certificatesService?: CertificatesService,
    @Optional() private readonly queueService?: QueueService,
    @Optional() private readonly pathCertificates?: PathCertificatesService,
  ) {}

  private async verifyCourseOwnership(
    courseId: string,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });

    if (!course) {
      throw new NotFoundException('Course not found');
    }

    if (user && user.role !== UserRole.ADMIN) {
      const isOwner =
        (user.stellarAddress && course.instructorAddress === user.stellarAddress) ||
        (user.id && (course.instructorAddress === user.id || course.instructor?.id === user.id));

      if (!isOwner) {
        throw new ForbiddenException('You are not authorized to manage content for this course');
      }
    }

    return course;
  }

  private async verifyModuleOwnership(
    moduleId: string,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const module = await this.prisma.courseModule.findUnique({
      where: { id: moduleId },
      include: {
        course: {
          include: { instructor: true },
        },
      },
    });

    if (!module) {
      throw new NotFoundException('Module not found');
    }

    if (user && user.role !== UserRole.ADMIN) {
      const course = module.course;
      const isOwner =
        (user.stellarAddress && course.instructorAddress === user.stellarAddress) ||
        (user.id && (course.instructorAddress === user.id || course.instructor?.id === user.id));

      if (!isOwner) {
        throw new ForbiddenException('You are not authorized to manage content for this course');
      }
    }

    return module;
  }

  async createModule(
    courseId: string,
    title: string,
    position: number,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    await this.verifyCourseOwnership(courseId, user);
    return this.prisma.courseModule.create({
      data: { courseId, title, position },
    });
  }

  async createLesson(
    moduleId: string,
    data: {
      title: string;
      description?: string;
      type?: string;
      videoUrl?: string;
      videoDuration?: number;
      quizDurationMinutes?: number;
      passThreshold?: number;
      maxAttempts?: number | null;
      attemptCooldownMinutes?: number;
      thumbnailUrl?: string;
      content?: string;
      resourceUrl?: string;
      position: number;
      isFree?: boolean;
    },
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const module = await this.verifyModuleOwnership(moduleId, user);

    const lesson = await this.prisma.lesson.create({
      data: {
        moduleId,
        title:         data.title,
        description:   data.description,
        type:          data.type as any ?? 'VIDEO',
        videoUrl:      data.videoUrl,
        videoDuration: data.videoDuration,
        quizDurationMinutes: data.quizDurationMinutes,
        ...(data.passThreshold !== undefined ? { passThreshold: data.passThreshold } : {}),
        ...(data.maxAttempts !== undefined ? { maxAttempts: data.maxAttempts } : {}),
        ...(data.attemptCooldownMinutes !== undefined
          ? { attemptCooldownMinutes: data.attemptCooldownMinutes }
          : {}),
        thumbnailUrl:  data.thumbnailUrl,
        content:       data.content,
        resourceUrl:   data.resourceUrl,
        position:      data.position,
        isFree:        data.isFree ?? false,
      },
    });

    await this.mirrorLegacyResourceUrl(lesson.id, data.resourceUrl);
    await this.recomputeCourseCounters(module.courseId);

    return lesson;
  }

  // ----------------------------------------------------------
  // CONTENT MANAGEMENT: UPDATE / DELETE / REORDER (#330)
  // ----------------------------------------------------------

  async verifyLessonOwnership(
    lessonId: string,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: { module: { select: { id: true, courseId: true } } },
    });

    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    await this.verifyCourseOwnership(lesson.module.courseId, user);
    return lesson;
  }

  async updateModule(
    moduleId: string,
    data: { title?: string; position?: number },
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const module = await this.verifyModuleOwnership(moduleId, user);

    const updated = await this.prisma.courseModule.update({
      where: { id: moduleId },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.position !== undefined ? { position: data.position } : {}),
      },
    });

    // Module order drives sequential drip pacing.
    if (data.position !== undefined && data.position !== module.position) {
      await this.dripSchedule.resyncCourseSchedules(module.courseId);
    }

    return updated;
  }

  async deleteModule(
    moduleId: string,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const module = await this.verifyModuleOwnership(moduleId, user);
    let deletedLessons = 0;

    await this.prisma.$transaction(async (tx) => {
      let lastLessonId: string | undefined;
      while (true) {
        const lessons = await tx.lesson.findMany({
          where: {
            moduleId,
            ...(lastLessonId ? { id: { gt: lastLessonId } } : {}),
          },
          orderBy: { id: 'asc' },
          select: { id: true },
          take: QUERY_BATCH_SIZE,
        });
        if (lessons.length === 0) {
          break;
        }

        const lessonIds = lessons.map(({ id }) => id);
        await this.purgeLessons(tx, lessonIds);
        deletedLessons += lessons.length;
        lastLessonId = lessonIds[lessonIds.length - 1];
        if (lessons.length < QUERY_BATCH_SIZE) {
          break;
        }
      }

      await tx.courseModule.delete({ where: { id: moduleId } });
      await this.syncCourseCounters(tx, module.courseId);
    });

    await this.dripSchedule.resyncCourseSchedules(module.courseId);

    return { success: true, id: moduleId, deletedLessons };
  }

  async updateLesson(
    lessonId: string,
    data: {
      title?: string;
      description?: string;
      type?: string;
      videoUrl?: string;
      videoDuration?: number;
      quizDurationMinutes?: number;
      passThreshold?: number;
      maxAttempts?: number | null;
      attemptCooldownMinutes?: number;
      thumbnailUrl?: string;
      content?: string;
      resourceUrl?: string;
      position?: number;
      isFree?: boolean;
    },
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const lesson = await this.verifyLessonOwnership(lessonId, user);

    const fields = [
      'title', 'description', 'type', 'videoUrl', 'videoDuration', 'quizDurationMinutes',
      'passThreshold', 'maxAttempts', 'attemptCooldownMinutes',
      'thumbnailUrl', 'content', 'resourceUrl', 'position', 'isFree',
    ] as const;
    const updateData: Record<string, unknown> = {};
    for (const field of fields) {
      if (data[field] !== undefined) updateData[field] = data[field];
    }

    const updated = await this.prisma.lesson.update({
      where: { id: lessonId },
      data: updateData as Prisma.LessonUpdateInput,
    });

    if (data.resourceUrl !== undefined) {
      await this.mirrorLegacyResourceUrl(lessonId, data.resourceUrl);
    }

    if (data.videoDuration !== undefined) {
      await this.recomputeCourseCounters(lesson.module.courseId);
    }

    if (data.position !== undefined && data.position !== lesson.position) {
      await this.dripSchedule.resyncCourseSchedules(lesson.module.courseId);
    }

    return updated;
  }

  async deleteLesson(
    lessonId: string,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const lesson = await this.verifyLessonOwnership(lessonId, user);
    const courseId = lesson.module.courseId;

    await this.prisma.$transaction(async (tx) => {
      await this.purgeLessons(tx, [lessonId]);
      await this.syncCourseCounters(tx, courseId);
    });

    await this.dripSchedule.resyncCourseSchedules(courseId);

    return { success: true, id: lessonId };
  }

  /**
   * Bulk reorder modules and lessons of a course in a single transaction.
   * Lessons may also be moved to another module of the same course.
   */
  async reorderCourseContent(
    courseId: string,
    data: {
      modules?: { id: string; position: number }[];
      lessons?: { id: string; position: number; moduleId?: string }[];
    },
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    await this.verifyCourseOwnership(courseId, user);

    const modules = data.modules ?? [];
    const lessons = data.lessons ?? [];

    if (modules.length === 0 && lessons.length === 0) {
      throw new BadRequestException('Provide at least one module or lesson position');
    }

    const moduleIds = modules.map((m) => m.id);
    const lessonIds = lessons.map((l) => l.id);
    if (new Set(moduleIds).size !== moduleIds.length || new Set(lessonIds).size !== lessonIds.length) {
      throw new BadRequestException('Duplicate IDs in reorder payload');
    }

    const requestedModuleIds = [
      ...new Set([
        ...moduleIds,
        ...lessons.flatMap((lesson) => lesson.moduleId ? [lesson.moduleId] : []),
      ]),
    ];
    const courseModuleIds = new Set<string>();
    for (let offset = 0; offset < requestedModuleIds.length; offset += QUERY_BATCH_SIZE) {
      const moduleIdBatch = requestedModuleIds.slice(offset, offset + QUERY_BATCH_SIZE);
      const courseModules = await this.prisma.courseModule.findMany({
        where: { courseId, id: { in: moduleIdBatch } },
        select: { id: true },
        take: moduleIdBatch.length,
      });
      for (const { id } of courseModules) {
        courseModuleIds.add(id);
      }
    }

    for (const m of modules) {
      if (!courseModuleIds.has(m.id)) {
        throw new BadRequestException(`Module ${m.id} does not belong to this course`);
      }
    }
    for (const l of lessons) {
      if (l.moduleId && !courseModuleIds.has(l.moduleId)) {
        throw new BadRequestException(`Module ${l.moduleId} does not belong to this course`);
      }
    }

    if (lessonIds.length > 0) {
      const courseLessonIds = new Set<string>();
      for (let offset = 0; offset < lessonIds.length; offset += QUERY_BATCH_SIZE) {
        const lessonIdBatch = lessonIds.slice(offset, offset + QUERY_BATCH_SIZE);
        const courseLessons = await this.prisma.lesson.findMany({
          where: { id: { in: lessonIdBatch }, module: { courseId } },
          select: { id: true },
          take: lessonIdBatch.length,
        });
        for (const { id } of courseLessons) {
          courseLessonIds.add(id);
        }
      }
      if (courseLessonIds.size !== lessonIds.length) {
        throw new BadRequestException('One or more lessons do not belong to this course');
      }
    }

    await this.prisma.$transaction([
      ...modules.map((m) =>
        this.prisma.courseModule.update({
          where: { id: m.id },
          data: { position: m.position },
        }),
      ),
      ...lessons.map((l) =>
        this.prisma.lesson.update({
          where: { id: l.id },
          data: { position: l.position, ...(l.moduleId ? { moduleId: l.moduleId } : {}) },
        }),
      ),
    ]);

    await this.recomputeCourseCounters(courseId);
    await this.dripSchedule.resyncCourseSchedules(courseId);

    return this.prisma.courseModule.findMany({
      where: { courseId },
      orderBy: { position: 'asc' },
      take: QUERY_BATCH_SIZE,
      include: {
        lessons: {
          orderBy: { position: 'asc' },
          take: QUERY_BATCH_SIZE,
          select: { id: true, title: true, position: true, moduleId: true },
        },
      },
    });
  }

  /**
   * Removes lessons together with dependent rows that are not cascaded by the
   * database (progress, Q&A, assignments). Quiz data, drip configs and unlocks
   * cascade on lesson delete.
   */
  private async purgeLessons(tx: Prisma.TransactionClient, lessonIds: string[]) {
    if (lessonIds.length === 0) return;

    await tx.answer.deleteMany({ where: { question: { lessonId: { in: lessonIds } } } });
    await tx.question.deleteMany({ where: { lessonId: { in: lessonIds } } });
    await tx.assignmentSubmission.deleteMany({
      where: { assignment: { lessonId: { in: lessonIds } } },
    });
    await tx.assignment.deleteMany({ where: { lessonId: { in: lessonIds } } });
    await tx.lessonProgress.deleteMany({ where: { lessonId: { in: lessonIds } } });
    await tx.lesson.deleteMany({ where: { id: { in: lessonIds } } });
  }

  /**
   * Recomputes course.totalLessons and course.totalDuration from the actual
   * lesson rows. Accepts either the root Prisma client or a transaction client.
   */
  private async syncCourseCounters(
    client: Prisma.TransactionClient | PrismaService,
    courseId: string,
  ) {
    const aggregate = await client.lesson.aggregate({
      where: { module: { courseId } },
      _count: { _all: true },
      _sum: { videoDuration: true },
    });

    const totalLessons = aggregate._count._all;
    const totalDuration = aggregate._sum.videoDuration ?? 0;

    await client.course.update({
      where: { id: courseId },
      data: { totalLessons, totalDuration },
    });

    return { totalLessons, totalDuration };
  }

  /** Recomputes course counters outside of a transaction. */
  async recomputeCourseCounters(courseId: string) {
    return this.syncCourseCounters(this.prisma, courseId);
  }

  /**
   * Admin-only recompute of course counters (issue #351 admin recompute flow).
   * Recomputes totalLessons/totalDuration for a single course or all courses.
   */
  async adminRecomputeCourseCounters(courseId?: string) {
    if (courseId) {
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
        select: { id: true },
      });
      if (!course) {
        throw new NotFoundException('Course not found');
      }
      const counters = await this.recomputeCourseCounters(courseId);
      return { courses: 1, results: [{ courseId, ...counters }] };
    }

    const results: { courseId: string; totalLessons: number; totalDuration: number }[] = [];
    let lastCourseId: string | undefined;
    while (true) {
      const courses = await this.prisma.course.findMany({
        where: lastCourseId ? { id: { gt: lastCourseId } } : {},
        orderBy: { id: 'asc' },
        select: { id: true },
        take: QUERY_BATCH_SIZE,
      });
      if (courses.length === 0) {
        break;
      }

      for (const course of courses) {
        const counters = await this.recomputeCourseCounters(course.id);
        results.push({ courseId: course.id, ...counters });
      }

      lastCourseId = courses[courses.length - 1].id;
      if (courses.length < QUERY_BATCH_SIZE) {
        break;
      }
    }
    return { courses: results.length, results };
  }

  async findLesson(lessonId: string) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: { module: { include: { course: true } }, assignment: true },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    return lesson;
  }

  /**
   * Returns a lesson for a viewer who has already passed the enrollment /
   * drip checks (issue #335). The stored video reference is never exposed;
   * it is replaced with a short-lived signed URL plus its expiry.
   */
  async findLessonForViewer(lessonId: string) {
    const lesson = await this.findLesson(lessonId);
    // Issue #499: downloadable resources, each with a short-lived signed URL.
    // Legacy `resourceUrl` stays on the lesson for backward compatibility; it is
    // mirrored into `resources`, which is the source of truth going forward.
    const resources = await this.prisma.lessonResource.findMany({
      where: { lessonId },
      orderBy: { createdAt: 'asc' },
    });
    return {
      ...this.withSignedVideoUrl(lesson),
      resources: resources.map((row) => presentLessonResource(row, this.cdn)),
    };
  }

  /**
   * Keeps lesson_resources in step with the deprecated Lesson.resourceUrl so
   * consumers still writing the old field see the file in the new list.
   * Idempotent through the (lessonId, url) unique key; blank values are ignored.
   */
  private async mirrorLegacyResourceUrl(lessonId: string, resourceUrl?: string | null) {
    const url = resourceUrl?.trim();
    if (!url) return;
    const name = url.replace(/[?#].*$/, '').split('/').filter(Boolean).pop()?.slice(0, 255) ?? null;
    await this.prisma.lessonResource.createMany({
      data: [{ lessonId, url, title: name ?? 'Lesson resource', fileName: name }],
      skipDuplicates: true,
    });
  }

  /** Swaps a lesson's stored videoUrl for a short-lived signed URL (issue #335). */
  withSignedVideoUrl<T extends { videoUrl?: string | null }>(lesson: T) {
    const signed = this.cdn.signLessonMediaUrl(lesson.videoUrl);
    return {
      ...lesson,
      videoUrl: signed?.url ?? null,
      videoUrlExpiresAt: signed?.expiresAt ?? null,
    };
  }

  /**
   * Stores or updates the thumbnail URL on a lesson record.
   * Issue #436 — the caller must own the lesson's course (admins may edit any
   * course). The route validates the body with UpdateLessonThumbnailDto.
   */
  async updateThumbnailUrl(
    lessonId: string,
    thumbnailUrl: string,
    user?: { id?: string; stellarAddress?: string; role?: string },
  ) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: { module: { include: { course: { include: { instructor: true } } } } },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');

    if (user && user.role !== UserRole.ADMIN) {
      const course = lesson.module?.course;
      const isOwner =
        !!course &&
        ((!!user.stellarAddress && course.instructorAddress === user.stellarAddress) ||
          (!!user.id &&
            (course.instructorAddress === user.id ||
              course.instructor?.id === user.id)));

      if (!isOwner) {
        throw new ForbiddenException(
          'You are not authorized to manage content for this course',
        );
      }
    }

    return this.prisma.lesson.update({
      where: { id: lessonId },
      data: { thumbnailUrl },
    });
  }

  // ----------------------------------------------------------
  // PROGRESS TRACKING
  // ----------------------------------------------------------

  private async verifyEnrollmentAndLesson(
    studentId: string,
    enrollmentId: string,
    lessonId: string,
  ) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: {
          include: {
            modules: {
              include: {
                lessons: {
                  select: { id: true },
                },
              },
            },
          },
        },
      },
    });

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }

    if (enrollment.studentId !== studentId) {
      throw new ForbiddenException('This enrollment does not belong to you');
    }

    const courseLessonIds = new Set(
      enrollment.course.modules.flatMap((m) => m.lessons.map((l) => l.id)),
    );
    if (!courseLessonIds.has(lessonId)) {
      throw new BadRequestException('Lesson does not belong to the enrolled course');
    }

    return enrollment;
  }

  /**
   * Verify enrollment is ACTIVE and the lesson is unlocked.
   * Throws ForbiddenException if not.
   */
  private async verifyEnrollmentActiveAndLessonUnlocked(
    enrollmentId: string,
    lessonId: string,
  ) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      select: { status: true },
    });

    if (!enrollment) {
      throw new NotFoundException('Enrollment not found');
    }

    // Only ACTIVE enrollments can update progress
    if (enrollment.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'This enrollment is not active and cannot be updated',
      );
    }

    // Check if the lesson is unlocked by drip schedule
    const isUnlocked = await this.dripSchedule.isLessonUnlocked(enrollmentId, lessonId);
    if (!isUnlocked) {
      throw new ForbiddenException('This lesson is locked by the drip schedule');
    }
  }

  /**
   * Mark a lesson as watched / completed by a student.
   * Automatically recalculates the enrollment progress percentage.
   * Called when the student reaches the end of a video or marks a text lesson done.
   *
   * Checks:
   * - Enrollment belongs to student
   * - Lesson belongs to course
   * - Enrollment is ACTIVE (not REFUNDED or COMPLETED)
   * - Lesson is unlocked (not drip-locked)
   */
  async markLessonComplete(
    studentId: string,
    enrollmentId: string,
    lessonId: string,
    watchedSecs?: number,
  ) {
    const enrollment = await this.verifyEnrollmentAndLesson(
      studentId,
      enrollmentId,
      lessonId,
    );

    // Verify enrollment is active and lesson is unlocked
    await this.verifyEnrollmentActiveAndLessonUnlocked(enrollmentId, lessonId);

    const existingProgress = await this.prisma.lessonProgress.findUnique({
      where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
      select: { completed: true },
    });

    const progress = await this.prisma.lessonProgress.upsert({
      where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
      create: {
        enrollmentId,
        lessonId,
        completed:   true,
        watchedSecs: watchedSecs ?? 0,
        completedAt: new Date(),
      },
      update: {
        completed:   true,
        watchedSecs: watchedSecs ?? 0,
        completedAt: new Date(),
      },
    });

    // Recalculate enrollment progress
    const progressPercent = await this.recalculateProgress(enrollmentId);
    if (!existingProgress?.completed) {
      await this.analytics.trackEvent(
        {
          eventType: SERVER_ANALYTICS_EVENTS.LESSON_COMPLETED,
          properties: {
            enrollmentId,
            lessonId,
            courseId: enrollment.courseId,
          },
        },
        { userId: studentId, source: 'server' },
      );
    }
    if (progressPercent === 100 && enrollment.status !== 'COMPLETED') {
      await this.analytics.trackEvent(
        {
          eventType: SERVER_ANALYTICS_EVENTS.COURSE_COMPLETED,
          properties: { enrollmentId, courseId: enrollment.courseId },
        },
        { userId: studentId, source: 'server' },
      );
    }

    return progress;
  }

  /**
   * Update video watch position (called periodically by the frontend player).
   *
   * Checks:
   * - Enrollment belongs to student
   * - Lesson belongs to course
   * - Enrollment is ACTIVE (not REFUNDED or COMPLETED)
   * - Lesson is unlocked (not drip-locked)
   */
  async updateWatchProgress(
    studentId: string,
    enrollmentId: string,
    lessonId: string,
    watchedSecs: number,
  ) {
    await this.verifyEnrollmentAndLesson(studentId, enrollmentId, lessonId);

    // Verify enrollment is active and lesson is unlocked
    await this.verifyEnrollmentActiveAndLessonUnlocked(enrollmentId, lessonId);

    return this.prisma.lessonProgress.upsert({
      where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
      create: { enrollmentId, lessonId, watchedSecs },
      update: { watchedSecs },
    });
  }

  async getStudentProgress(enrollmentId: string) {
    return this.prisma.lessonProgress.findMany({
      where: { enrollmentId },
      include: { lesson: { select: { title: true, position: true } } },
      orderBy: { lesson: { position: 'asc' } },
      take: QUERY_BATCH_SIZE,
    });
  }

  private async recalculateProgress(enrollmentId: string) {
    const enrollment = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        course: {
          include: {
            instructor: { select: { id: true } },
            modules: { include: { lessons: true } },
          },
        },
      },
    });
    if (!enrollment) return;

    const allLessons = enrollment.course.modules.flatMap((m) => m.lessons);
    const total = allLessons.length;
    if (total === 0) return;

    const completed = await this.prisma.lessonProgress.count({
      where: { enrollmentId, completed: true },
    });

    const progressPercent = Math.round((completed / total) * 100);

    let newlyCompleted = false;
    if (progressPercent === 100) {
      const completion = await this.prisma.enrollment.updateMany({
        where: { id: enrollmentId, status: { not: 'COMPLETED' } },
        data: {
          progressPercent,
          status: 'COMPLETED',
          completedAt: new Date(),
        },
      });
      newlyCompleted = completion.count > 0;
      if (!newlyCompleted) {
        await this.prisma.enrollment.update({
          where: { id: enrollmentId },
          data: { progressPercent },
        });
      }
    } else {
      await this.prisma.enrollment.update({
        where: { id: enrollmentId },
        data: { progressPercent },
      });
    }

    if (newlyCompleted) {
      await this.notifyCourseCompletion(enrollment);
    }

    if (progressPercent === 100) {
      try {
        if (this.queueService) {
          await this.queueService.enqueueCertificateIssuance(enrollment.studentId, enrollment.courseId);
        } else {
          await this.issueCertificatesDirectly(enrollment.studentId, enrollment.courseId);
        }
      } catch (err: any) {
        this.logger.warn(`Could not enqueue certificate issuance, falling back to direct: ${err.message}`);
        await this.issueCertificatesDirectly(enrollment.studentId, enrollment.courseId);
      }
    }

    this.logger.debug(`Enrollment ${enrollmentId} progress: ${progressPercent}%`);
    return progressPercent;
  }

  private async notifyCourseCompletion(enrollment: {
    id: string;
    studentId: string;
    courseId: string;
    course: { title: string; instructor: { id: string } };
  }) {
    const { course, studentId } = enrollment;
    const recipients = new Set([studentId, course.instructor.id]);
    const data = {
      courseId: enrollment.courseId,
      enrollmentId: enrollment.id,
      progressPercent: 100,
    };

    await Promise.all(
      [...recipients].map((userId) =>
        this.notifications.notifyUser(
          userId,
          NotificationType.COURSE_COMPLETED,
          userId === studentId ? `Course completed: ${course.title}` : 'A student completed your course',
          userId === studentId
            ? `Congratulations! You have completed "${course.title}" (100%). Your certificate will be issued shortly.`
            : `A student has completed "${course.title}".`,
          data,
        ),
      ),
    );
  }

  /** Issues course and path certificates in-process when the queue is unavailable. */
  private async issueCertificatesDirectly(studentId: string, courseId: string) {
    await this.certificatesService?.issueAutomatic(studentId, courseId);
    await this.pathCertificates?.issueForCompletedCourse(studentId, courseId);
  }

  // ----------------------------------------------------------
  // LESSON BOOKMARKS
  // ----------------------------------------------------------

  async createBookmark(studentId: string, lessonId: string) {
    const lesson = await this.prisma.lesson.findUnique({ where: { id: lessonId } });
    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    const bookmark = await this.prisma.lessonBookmark.upsert({
      where: { studentId_lessonId: { studentId, lessonId } },
      create: { studentId, lessonId },
      update: {}, // If exists, just return it
    });

    return bookmark;
  }

  async getBookmarks(studentId: string) {
    return this.prisma.lessonBookmark.findMany({
      where: { studentId },
      include: {
        lesson: {
          select: {
            id: true,
            title: true,
            moduleId: true,
            module: { select: { id: true, title: true, courseId: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async deleteBookmark(studentId: string, lessonId: string) {
    const bookmark = await this.prisma.lessonBookmark.findUnique({
      where: { studentId_lessonId: { studentId, lessonId } },
    });

    if (!bookmark) {
      throw new NotFoundException('Bookmark not found');
    }

    await this.prisma.lessonBookmark.delete({
      where: { studentId_lessonId: { studentId, lessonId } },
    });

    return { message: 'Bookmark deleted' };
  }

  // ----------------------------------------------------------
  // LESSON NOTES
  // ----------------------------------------------------------

  async createNote(studentId: string, lessonId: string, data: { timestamp: number; text: string }) {
    const lesson = await this.prisma.lesson.findUnique({ where: { id: lessonId } });
    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    return this.prisma.lessonNote.create({
      data: {
        studentId,
        lessonId,
        timestamp: data.timestamp,
        text: data.text,
      },
    });
  }

  async getNotes(studentId: string, lessonId: string) {
    return this.prisma.lessonNote.findMany({
      where: { studentId, lessonId },
      orderBy: { timestamp: 'asc' },
    });
  }

  async getNotesByStudent(studentId: string) {
    return this.prisma.lessonNote.findMany({
      where: { studentId },
      include: {
        lesson: {
          select: {
            id: true,
            title: true,
            moduleId: true,
            module: { select: { id: true, title: true, courseId: true } },
          },
        },
      },
      orderBy: [{ lessonId: 'asc' }, { timestamp: 'asc' }],
    });
  }

  async updateNote(studentId: string, noteId: string, data: { timestamp?: number; text?: string }) {
    const note = await this.prisma.lessonNote.findUnique({ where: { id: noteId } });

    if (!note) {
      throw new NotFoundException('Note not found');
    }

    if (note.studentId !== studentId) {
      throw new ForbiddenException('You cannot edit this note');
    }

    return this.prisma.lessonNote.update({
      where: { id: noteId },
      data: {
        ...(data.timestamp !== undefined && { timestamp: data.timestamp }),
        ...(data.text !== undefined && { text: data.text }),
      },
    });
  }

  async deleteNote(studentId: string, noteId: string) {
    const note = await this.prisma.lessonNote.findUnique({ where: { id: noteId } });

    if (!note) {
      throw new NotFoundException('Note not found');
    }

    if (note.studentId !== studentId) {
      throw new ForbiddenException('You cannot delete this note');
    }

    await this.prisma.lessonNote.delete({ where: { id: noteId } });
    return { message: 'Note deleted' };
  }
}

