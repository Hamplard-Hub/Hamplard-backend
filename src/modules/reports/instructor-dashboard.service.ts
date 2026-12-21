import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { InstructorDashboardQueryDto } from './dto/instructor-dashboard-query.dto';

const DASHBOARD_BATCH_SIZE = 500;

function* chunked<T>(items: T[], size = DASHBOARD_BATCH_SIZE): Generator<T[]> {
  for (let offset = 0; offset < items.length; offset += size) {
    yield items.slice(offset, offset + size);
  }
}

async function processBatches<T extends { id: string }>(
  fetchBatch: (cursor: string | undefined) => Promise<T[]>,
  processBatch: (batch: T[]) => void | Promise<void>,
): Promise<void> {
  let cursor: string | undefined;

  while (true) {
    const batch = await fetchBatch(cursor);
    if (batch.length === 0) {
      break;
    }

    await processBatch(batch);
    cursor = batch[batch.length - 1].id;
    if (batch.length < DASHBOARD_BATCH_SIZE) {
      break;
    }
  }
}

interface ResolvedPeriod {
  from: Date | null;
  to: Date | null;
}

export interface PerCourseMetrics {
  courseId: string;
  courseName: string;
  enrollments: {
    total: number;
    completed: number;
    completionRate: number;
    activeCount: number;
  };
  ratings: {
    average: number;
    totalReviews: number;
  };
  performance: {
    averageQuizScore: number | null;
    averageExamScore: number | null;
  };
  submissions: {
    pending: number;
    approved: number;
    rejected: number;
  };
}

export interface InstructorDashboardReport {
  instructor: { id: string; name: string | null };
  period: { from: string | null; to: string | null };
  generatedAt: string;
  courseMetrics: PerCourseMetrics[];
  summary: {
    totalCourses: number;
    totalEnrollments: number;
    averageCompletionRate: number;
    averageRating: number;
    totalPendingSubmissions: number;
  };
}

@Injectable()
export class InstructorDashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getDashboard(
    instructorId: string,
    dto: InstructorDashboardQueryDto,
  ): Promise<InstructorDashboardReport> {
    // Verify instructor exists
    const instructor = await this.prisma.user.findUnique({
      where: { id: instructorId },
      select: { id: true, name: true, role: true, stellarAddress: true },
    });
    if (!instructor) throw new NotFoundException('Instructor not found');
    if (instructor.role !== 'INSTRUCTOR') {
      throw new BadRequestException('User is not an instructor');
    }

    const period = this.resolvePeriod(dto);

    const courses: { id: string; title: string }[] = [];
    await processBatches(
      (cursor) =>
        this.prisma.course.findMany({
          where: { instructorAddress: instructor.stellarAddress ?? '__none__' },
          orderBy: { id: 'asc' },
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          take: DASHBOARD_BATCH_SIZE,
          select: { id: true, title: true },
        }),
      (batch) => {
        courses.push(...batch);
      },
    );

    if (courses.length === 0) {
      return {
        instructor: { id: instructor.id, name: instructor.name },
        period: {
          from: period.from ? period.from.toISOString() : null,
          to: period.to ? period.to.toISOString() : null,
        },
        generatedAt: new Date().toISOString(),
        courseMetrics: [],
        summary: {
          totalCourses: 0,
          totalEnrollments: 0,
          averageCompletionRate: 0,
          averageRating: 0,
          totalPendingSubmissions: 0,
        },
      };
    }

    const courseIds = courses.map((c) => c.id);

    // Fetch all metrics in parallel
    const [enrollmentData, reviewData, quizData, examData, assignmentData] =
      await Promise.all([
        this.getEnrollmentMetrics(courseIds, period),
        this.getReviewMetrics(courseIds, period),
        this.getQuizMetrics(courseIds, period),
        this.getExamMetrics(courseIds, period),
        this.getAssignmentMetrics(courseIds),
      ]);

    // Build per-course metrics
    const courseMetrics = courses.map((course) => {
      const enrollments = enrollmentData[course.id] || {
        total: 0,
        completed: 0,
        active: 0,
      };
      const reviews = reviewData[course.id] || {
        average: 0,
        count: 0,
      };
      const quizzes = quizData[course.id] || { averageScore: null };
      const exams = examData[course.id] || { averageScore: null };
      const submissions = assignmentData[course.id] || {
        pending: 0,
        approved: 0,
        rejected: 0,
      };

      return {
        courseId: course.id,
        courseName: course.title,
        enrollments: {
          total: enrollments.total,
          completed: enrollments.completed,
          completionRate: this.rate(enrollments.completed, enrollments.total),
          activeCount: enrollments.active,
        },
        ratings: {
          average: this.round(reviews.average),
          totalReviews: reviews.count,
        },
        performance: {
          averageQuizScore: quizzes.averageScore,
          averageExamScore: exams.averageScore,
        },
        submissions: {
          pending: submissions.pending,
          approved: submissions.approved,
          rejected: submissions.rejected,
        },
      };
    });

    // Calculate summary
    const totalEnrollments = courseMetrics.reduce(
      (sum, m) => sum + m.enrollments.total,
      0,
    );
    const totalCompleted = courseMetrics.reduce(
      (sum, m) => sum + m.enrollments.completed,
      0,
    );
    const averageCompletionRate = this.rate(totalCompleted, totalEnrollments);
    const averageRating =
      courseMetrics.length > 0
        ? this.round(
            courseMetrics.reduce((sum, m) => sum + m.ratings.average, 0) /
              courseMetrics.length,
          )
        : 0;
    const totalPendingSubmissions = courseMetrics.reduce(
      (sum, m) => sum + m.submissions.pending,
      0,
    );

    return {
      instructor: { id: instructor.id, name: instructor.name },
      period: {
        from: period.from ? period.from.toISOString() : null,
        to: period.to ? period.to.toISOString() : null,
      },
      generatedAt: new Date().toISOString(),
      courseMetrics,
      summary: {
        totalCourses: courses.length,
        totalEnrollments,
        averageCompletionRate,
        averageRating,
        totalPendingSubmissions,
      },
    };
  }

  // ----------------------------------------------------------
  // ENROLLMENT METRICS
  // ----------------------------------------------------------

  private async getEnrollmentMetrics(
    courseIds: string[],
    period: ResolvedPeriod,
  ): Promise<
    Record<string, { total: number; completed: number; active: number }>
  > {
    const result: Record<string, { total: number; completed: number; active: number }> =
      {};

    for (const courseId of courseIds) {
      result[courseId] = { total: 0, completed: 0, active: 0 };
    }

    for (const courseIdBatch of chunked(courseIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.enrollment.findMany({
            where: {
              courseId: { in: courseIdBatch },
              ...this.dateFilter('enrolledAt', period),
            },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: { id: true, courseId: true, status: true },
          }),
        (batch) => {
          for (const enrollment of batch) {
            result[enrollment.courseId].total++;
            if (enrollment.status === 'COMPLETED') {
              result[enrollment.courseId].completed++;
            } else if (enrollment.status === 'ACTIVE') {
              result[enrollment.courseId].active++;
            }
          }
        },
      );
    }

    return result;
  }

  // ----------------------------------------------------------
  // REVIEW METRICS
  // ----------------------------------------------------------

  private async getReviewMetrics(
    courseIds: string[],
    period: ResolvedPeriod,
  ): Promise<Record<string, { average: number; count: number }>> {
    const result: Record<string, { average: number; count: number }> = {};
    const totalRatings: Record<string, number> = {};

    for (const courseId of courseIds) {
      result[courseId] = { average: 0, count: 0 };
      totalRatings[courseId] = 0;
    }

    for (const courseIdBatch of chunked(courseIds)) {
      const reviews = await this.prisma.courseReview.groupBy({
        by: ['courseId'],
        where: {
          courseId: { in: courseIdBatch },
          ...this.dateFilter('createdAt', period),
        },
        _avg: { rating: true },
        _count: { _all: true },
      });

      for (const review of reviews) {
        const count = review._count._all;
        totalRatings[review.courseId] +=
          this.toNumber(review._avg.rating ?? 0) * count;
        result[review.courseId].count += count;
      }
    }

    for (const courseId of courseIds) {
      if (result[courseId].count > 0) {
        result[courseId].average = totalRatings[courseId] / result[courseId].count;
      }
    }

    return result;
  }

  // ----------------------------------------------------------
  // QUIZ METRICS
  // ----------------------------------------------------------

  private async getQuizMetrics(
    courseIds: string[],
    period: ResolvedPeriod,
  ): Promise<Record<string, { averageScore: number | null }>> {
    const moduleToCourseLookup = new Map<string, string>();
    const moduleIds: string[] = [];
    for (const courseIdBatch of chunked(courseIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.courseModule.findMany({
            where: { courseId: { in: courseIdBatch } },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: { id: true, courseId: true },
          }),
        (batch) => {
          for (const module of batch) {
            moduleIds.push(module.id);
            moduleToCourseLookup.set(module.id, module.courseId);
          }
        },
      );
    }

    const result: Record<string, { averageScore: number | null }> = {};
    for (const courseId of courseIds) {
      result[courseId] = { averageScore: null };
    }
    if (moduleIds.length === 0) {
      return result;
    }

    const lessonToModule = new Map<string, string>();
    const lessonIds: string[] = [];
    for (const moduleIdBatch of chunked(moduleIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.lesson.findMany({
            where: { moduleId: { in: moduleIdBatch } },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: { id: true, moduleId: true },
          }),
        (batch) => {
          for (const lesson of batch) {
            lessonIds.push(lesson.id);
            lessonToModule.set(lesson.id, lesson.moduleId);
          }
        },
      );
    }
    if (lessonIds.length === 0) {
      return result;
    }

    const courseScoreTotals: Record<string, { total: number; count: number }> = {};
    for (const courseId of courseIds) {
      courseScoreTotals[courseId] = { total: 0, count: 0 };
    }

    for (const lessonIdBatch of chunked(lessonIds)) {
      const quizAttempts = await this.prisma.quizAttempt.groupBy({
        by: ['lessonId'],
        where: {
          lessonId: { in: lessonIdBatch },
          ...this.dateFilter('attemptedAt', period),
        },
        _avg: { score: true },
      });

      for (const attempt of quizAttempts) {
        const moduleId = lessonToModule.get(attempt.lessonId);
        const courseId = moduleId ? moduleToCourseLookup.get(moduleId) : undefined;
        if (courseId) {
          courseScoreTotals[courseId].total += this.toNumber(attempt._avg.score ?? 0);
          courseScoreTotals[courseId].count++;
        }
      }
    }

    for (const courseId of courseIds) {
      const scores = courseScoreTotals[courseId];
      if (scores.count > 0) {
        result[courseId].averageScore = this.round(scores.total / scores.count);
      }
    }

    return result;
  }

  // ----------------------------------------------------------
  // EXAM METRICS
  // ----------------------------------------------------------

  private async getExamMetrics(
    courseIds: string[],
    period: ResolvedPeriod,
  ): Promise<Record<string, { averageScore: number | null }>> {
    const examToCourse = new Map<string, string>();
    const examIds: string[] = [];
    for (const courseIdBatch of chunked(courseIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.exam.findMany({
            where: { courseId: { in: courseIdBatch } },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: { id: true, courseId: true },
          }),
        (batch) => {
          for (const exam of batch) {
            examIds.push(exam.id);
            examToCourse.set(exam.id, exam.courseId);
          }
        },
      );
    }

    const result: Record<string, { averageScore: number | null }> = {};
    for (const courseId of courseIds) {
      result[courseId] = { averageScore: null };
    }
    const courseScoreTotals: Record<string, { total: number; count: number }> = {};
    for (const courseId of courseIds) {
      courseScoreTotals[courseId] = { total: 0, count: 0 };
    }

    for (const examIdBatch of chunked(examIds)) {
      const examAttempts = await this.prisma.examAttempt.groupBy({
        by: ['examId'],
        where: {
          examId: { in: examIdBatch },
          ...this.dateFilter('attemptedAt', period),
        },
        _avg: { score: true },
      });

      for (const attempt of examAttempts) {
        const courseId = examToCourse.get(attempt.examId);
        if (courseId) {
          courseScoreTotals[courseId].total += this.toNumber(attempt._avg.score ?? 0);
          courseScoreTotals[courseId].count++;
        }
      }
    }

    for (const courseId of courseIds) {
      const scores = courseScoreTotals[courseId];
      if (scores.count > 0) {
        result[courseId].averageScore = this.round(scores.total / scores.count);
      }
    }

    return result;
  }

  // ----------------------------------------------------------
  // ASSIGNMENT METRICS
  // ----------------------------------------------------------

  private async getAssignmentMetrics(
    courseIds: string[],
  ): Promise<
    Record<string, { pending: number; approved: number; rejected: number }>
  > {
    const moduleToCourseLookup = new Map<string, string>();
    const moduleIds: string[] = [];
    for (const courseIdBatch of chunked(courseIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.courseModule.findMany({
            where: { courseId: { in: courseIdBatch } },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: { id: true, courseId: true },
          }),
        (batch) => {
          for (const module of batch) {
            moduleIds.push(module.id);
            moduleToCourseLookup.set(module.id, module.courseId);
          }
        },
      );
    }

    if (moduleIds.length === 0) {
      const result: Record<
        string,
        { pending: number; approved: number; rejected: number }
      > = {};
      for (const courseId of courseIds) {
        result[courseId] = { pending: 0, approved: 0, rejected: 0 };
      }
      return result;
    }

    const lessonToModule = new Map<string, string>();
    const lessonIds: string[] = [];
    for (const moduleIdBatch of chunked(moduleIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.lesson.findMany({
            where: { moduleId: { in: moduleIdBatch } },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: { id: true, moduleId: true },
          }),
        (batch) => {
          for (const lesson of batch) {
            lessonIds.push(lesson.id);
            lessonToModule.set(lesson.id, lesson.moduleId);
          }
        },
      );
    }

    if (lessonIds.length === 0) {
      const result: Record<
        string,
        { pending: number; approved: number; rejected: number }
      > = {};
      for (const courseId of courseIds) {
        result[courseId] = { pending: 0, approved: 0, rejected: 0 };
      }
      return result;
    }

    // Count submissions as each bounded page is read.
    const result: Record<
      string,
      { pending: number; approved: number; rejected: number }
    > = {};
    for (const courseId of courseIds) {
      result[courseId] = { pending: 0, approved: 0, rejected: 0 };
    }

    for (const lessonIdBatch of chunked(lessonIds)) {
      await processBatches(
        (cursor) =>
          this.prisma.assignmentSubmission.findMany({
            where: { assignment: { lessonId: { in: lessonIdBatch } } },
            orderBy: { id: 'asc' },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: DASHBOARD_BATCH_SIZE,
            select: {
              id: true,
              status: true,
              assignment: { select: { lessonId: true } },
            },
          }),
        (batch) => {
          for (const submission of batch) {
            const moduleId = lessonToModule.get(submission.assignment.lessonId);
            const courseId = moduleId ? moduleToCourseLookup.get(moduleId) : undefined;
            if (!courseId) {
              continue;
            }

            if (submission.status === 'PENDING') {
              result[courseId].pending++;
            } else if (submission.status === 'APPROVED') {
              result[courseId].approved++;
            } else if (submission.status === 'REJECTED') {
              result[courseId].rejected++;
            }
          }
        },
      );
    }

    return result;
  }

  // ----------------------------------------------------------
  // HELPERS
  // ----------------------------------------------------------

  private resolvePeriod(dto: InstructorDashboardQueryDto): ResolvedPeriod {
    const from = dto.from ? new Date(dto.from) : null;
    const to = dto.to ? new Date(dto.to) : null;

    if (from && Number.isNaN(from.getTime())) {
      throw new BadRequestException('from is not a valid date');
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new BadRequestException('to is not a valid date');
    }
    if (from && to && from > to) {
      throw new BadRequestException('from must be on or before to');
    }
    return { from, to };
  }

  private dateFilter(
    field: 'enrolledAt' | 'createdAt' | 'attemptedAt',
    period: ResolvedPeriod,
  ): Record<string, Prisma.DateTimeFilter> | Record<string, never> {
    if (!period.from && !period.to) return {};
    const range: Prisma.DateTimeFilter = {};
    if (period.from) range.gte = period.from;
    if (period.to) range.lte = period.to;
    return { [field]: range };
  }

  private toNumber(value: Prisma.Decimal | number | null | undefined): number {
    if (value === null || value === undefined) return 0;
    return typeof value === 'number' ? value : Number(value);
  }

  private round(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private rate(numerator: number, denominator: number): number {
    if (!denominator) return 0;
    return Math.round((numerator / denominator) * 10000) / 10000;
  }
}
