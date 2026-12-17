import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateFlagDto } from './dto/create-flag.dto';
import { ResolveFlagDto } from './dto/resolve-flag.dto';
import { ReportStatus, ReportTargetType, CourseStatus, ReportCategory } from '@prisma/client';
import { CoursesService } from '../courses/courses.service';

export const DEFAULT_UNPUBLISH_THRESHOLD = 3;

@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly courses: CoursesService,
  ) {}

  async createFlag(reporterId: string, dto: CreateFlagDto) {
    if (!Object.values(ReportCategory).includes(dto.category)) {
      throw new BadRequestException(`Invalid flag category: ${dto.category}`);
    }

    const existingFlag = await this.prisma.abuseReport.findFirst({
      where: {
        reporterId,
        targetType: dto.targetType,
        targetId: dto.targetId,
        status: { in: [ReportStatus.PENDING, ReportStatus.UNDER_REVIEW] },
      },
    });

    if (existingFlag) {
      throw new ConflictException(
        'A pending or under-review report already exists for this reporter and target.',
      );
    }

    const report = await this.prisma.abuseReport.create({
      data: {
        reporterId,
        targetType: dto.targetType,
        targetId: dto.targetId,
        category: dto.category,
        description: dto.description,
        status: ReportStatus.PENDING,
      },
    });

    // Check pending flags threshold for automatic unpublish/hide.
    // count() does not support distinct, so group by reporter and count the groups.
    const reporterGroups = await this.prisma.abuseReport.groupBy({
      by: ['reporterId'],
      where: {
        targetType: dto.targetType,
        targetId: dto.targetId,
        status: { in: [ReportStatus.PENDING, ReportStatus.UNDER_REVIEW] },
      },
    });

    let pendingCount = reporterGroups.length;
    if (dto.targetType === ReportTargetType.COURSE && reporterGroups.length > 0) {
      const reporterIds = reporterGroups.map((g) => g.reporterId);
      const enrollments = await this.prisma.enrollment.findMany({
        where: {
          courseId: dto.targetId,
          studentId: { in: reporterIds },
        },
        select: { studentId: true },
      });
      pendingCount = new Set(enrollments.map((e) => e.studentId)).size;
    }

    let autoActionTaken = false;
    if (pendingCount >= DEFAULT_UNPUBLISH_THRESHOLD) {
      autoActionTaken = await this.handleAutoUnpublish(dto.targetType, dto.targetId);
    }

    return {
      report,
      pendingCount,
      autoActionTaken,
    };
  }

  private async handleAutoUnpublish(targetType: ReportTargetType, targetId: string): Promise<boolean> {
    try {
      if (targetType === ReportTargetType.COURSE) {
        const course = await this.prisma.course.findUnique({
          where: { id: targetId },
          include: { instructor: true },
        });
        if (course && course.status !== CourseStatus.PAUSED) {
          // Issue #232 — pauseCourse also drops the course from search and caches
          const paused = await this.courses.pauseCourse(targetId);
          if (paused) {
            this.logger.warn(`Course ${targetId} automatically paused due to flag threshold reach`);
            if (course.instructor?.id) {
              await this.prisma.notification
                ?.create({
                  data: {
                    userId: course.instructor.id,
                    type: 'COURSE_PAUSED',
                    title: 'Course paused for moderation review',
                    message: `Your course "${course.title ?? targetId}" was automatically paused after receiving multiple reports and is under review.`,
                  } as any,
                })
                .catch(() => undefined);
            }
          }
          return paused;
        }
      } else if (targetType === ReportTargetType.COMMENT) {
        const comment = await this.prisma.discussionComment.findUnique({ where: { id: targetId } });
        if (comment && !comment.hidden) {
          await this.prisma.discussionComment.update({
            where: { id: targetId },
            data: { hidden: true },
          });
          this.logger.warn(`Discussion comment ${targetId} automatically hidden due to flag threshold reach`);
          return true;
        }
      }
    } catch (err) {
      this.logger.error(`Failed automatic unpublish for ${targetType} ${targetId}: ${err.message}`);
    }
    return false;
  }

  async resolveFlag(flagId: string, adminId: string, dto: ResolveFlagDto) {
    const flag = await this.prisma.abuseReport.findUnique({ where: { id: flagId } });
    if (!flag) {
      throw new NotFoundException(`Flag report with ID ${flagId} not found`);
    }

    const updated = await this.prisma.abuseReport.update({
      where: { id: flagId },
      data: {
        status: dto.status,
        resolvedById: adminId,
        resolutionNote: dto.resolutionNote,
        resolvedAt: new Date(),
      },
    });

    if (dto.status === ReportStatus.DISMISSED && flag.targetType === ReportTargetType.COURSE) {
      const remainingActive = await this.prisma.abuseReport.count({
        where: {
          targetType: flag.targetType,
          targetId: flag.targetId,
          status: { in: [ReportStatus.PENDING, ReportStatus.UNDER_REVIEW] },
        },
      });

      if (remainingActive === 0) {
        const course = await this.prisma.course.findUnique({ where: { id: flag.targetId } });
        if (course && course.status === CourseStatus.PAUSED) {
          await this.prisma.course.update({
            where: { id: flag.targetId },
            data: { status: CourseStatus.ACTIVE },
          });
          this.logger.log(`Course ${flag.targetId} restored to ACTIVE after all reports were dismissed`);
        }
      }
    }

    this.logger.log(`Flag ${flagId} resolved by admin ${adminId} to status ${dto.status}`);
    return updated;
  }

  async getDashboardListing(query: {
    status?: ReportStatus;
    targetType?: ReportTargetType;
    category?: ReportCategory;
    page?: number;
    limit?: number;
  }) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? query.limit : 10;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status) where.status = query.status;
    if (query.targetType) where.targetType = query.targetType;
    if (query.category) where.category = query.category;

    const [reports, total] = await Promise.all([
      this.prisma.abuseReport.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          reporter: { select: { id: true, name: true, email: true } },
          resolvedBy: { select: { id: true, name: true, email: true } },
        },
      }),
      this.prisma.abuseReport.count({ where }),
    ]);

    return {
      data: reports,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Reporter-facing: list reports submitted by the given user.
   * Consolidated from the legacy ReportsService (issue #459).
   */
  async listMyReports(
    reporterId: string,
    query: {
      status?: ReportStatus;
      targetType?: ReportTargetType;
      page?: number;
      limit?: number;
    } = {},
  ) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? query.limit : 10;
    const skip = (page - 1) * limit;

    const where: any = { reporterId };
    if (query.status) where.status = query.status;
    if (query.targetType) where.targetType = query.targetType;

    const [reports, total] = await Promise.all([
      this.prisma.abuseReport.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.abuseReport.count({ where }),
    ]);

    return {
      data: reports,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Reporter-facing: get a single report owned by the given user.
   */
  async getMyReport(reporterId: string, reportId: string) {
    const report = await this.prisma.abuseReport.findFirst({
      where: { id: reportId, reporterId },
    });
    if (!report) {
      throw new NotFoundException(`Report with ID ${reportId} not found`);
    }
    return report;
  }

  /**
   * Aggregated open-report counts per target, used by the moderation dashboard.
   */
  async getTargetCounts(targetType?: ReportTargetType) {
    const where: any = {
      status: { in: [ReportStatus.PENDING, ReportStatus.UNDER_REVIEW] },
    };
    if (targetType) where.targetType = targetType;

    const groups = await this.prisma.abuseReport.groupBy({
      by: ['targetType', 'targetId'],
      where,
      _count: { _all: true },
    });

    return groups
      .map((g) => ({
        targetType: g.targetType,
        targetId: g.targetId,
        count: (g as any)._count?._all ?? 0,
      }))
      .sort((a, b) => b.count - a.count);
  }

  /**
   * Top reported targets across the moderation queue.
   */
  async getTopReportedTargets(limit = 10, targetType?: ReportTargetType) {
    const counts = await this.getTargetCounts(targetType);
    return counts.slice(0, limit > 0 ? limit : 10);
  }

  /**
   * Admin status update on a report (legacy ReportsService capability).
   * Delegates to resolveFlag so side effects stay in one place.
   */
  async updateReportStatus(
    reportId: string,
    adminId: string,
    dto: ResolveFlagDto,
  ) {
    return this.resolveFlag(reportId, adminId, dto);
  }
}
