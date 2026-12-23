import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Badge, BadgeRequirementType, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

export type CreateBadgeInput = {
  code: string;
  name: string;
  description?: string;
  iconUrl?: string;
  requirementType: BadgeRequirementType;
  requirementValue: number;
  isActive?: boolean;
};

export type UpdateBadgeInput = Partial<CreateBadgeInput>;

export type MilestoneEvent = {
  type: BadgeRequirementType;
};

const MAX_PAGE_SIZE = 100;
const QUERY_BATCH_SIZE = 500;

@Injectable()
export class BadgesService {
  constructor(private readonly prisma: PrismaService) {}

  createBadge(input: CreateBadgeInput) {
    return this.prisma.badge.create({ data: input });
  }

  async getCatalog(page = 1, limit = 20) {
    const pageNum = Math.max(1, page);
    const pageLimit = Math.min(100, Math.max(1, limit));
    const skip = (pageNum - 1) * pageLimit;

    const [data, total] = await Promise.all([
      this.prisma.badge.findMany({
        orderBy: { createdAt: 'asc' },
        skip,
        take: pageLimit,
      }),
      this.prisma.badge.count(),
    ]);

    return {
      data,
      meta: {
        total,
        page: pageNum,
        limit: pageLimit,
        totalPages: Math.ceil(total / pageLimit),
      },
    };
  }

  async getActiveBadges(page = 1, limit = 20) {
    const pageNum = Math.max(1, page);
    const pageLimit = Math.min(MAX_PAGE_SIZE, Math.max(1, limit));
    const where = { isActive: true };

    const [data, total] = await Promise.all([
      this.prisma.badge.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip: (pageNum - 1) * pageLimit,
        take: pageLimit,
      }),
      this.prisma.badge.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page: pageNum,
        limit: pageLimit,
        totalPages: Math.ceil(total / pageLimit),
      },
    };
  }

  async seedCatalog(badges: CreateBadgeInput[]) {
    const seededBadges = await this.prisma.$transaction(
      badges.map((badge) =>
        this.prisma.badge.upsert({
          where: { code: badge.code },
          create: badge,
          update: badge,
        }),
      ),
    );

    return seededBadges.sort(
      (first, second) => first.createdAt.getTime() - second.createdAt.getTime(),
    );
  }

  async updateBadge(id: string, input: UpdateBadgeInput) {
    const badge = await this.prisma.badge.findUnique({ where: { id } });
    if (!badge) {
      throw new NotFoundException('Badge not found');
    }

    return this.prisma.badge.update({ where: { id }, data: input });
  }

  async handleMilestoneEvent(studentId: string, event: MilestoneEvent) {
    const student = await this.prisma.user.findUnique({
      where: { id: studentId },
      select: { id: true, role: true },
    });
    if (!student) {
      throw new NotFoundException('Student not found');
    }
    if (student.role !== UserRole.STUDENT) {
      throw new BadRequestException('Badges can only be awarded to students');
    }

    return this.prisma.$transaction(async (transaction) => {
      const eligible: Badge[] = [];
      let cursor: string | undefined;

      while (true) {
        const badges = await transaction.badge.findMany({
          where: { isActive: true, requirementType: event.type },
          orderBy: { id: 'asc' },
          take: QUERY_BATCH_SIZE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        if (badges.length === 0) {
          break;
        }

        const earned = await transaction.studentBadge.findMany({
          where: { studentId, badgeId: { in: badges.map(({ id }) => id) } },
          select: { badgeId: true },
          take: QUERY_BATCH_SIZE,
        });
        const earnedIds = new Set(earned.map(({ badgeId }) => badgeId));

        for (const badge of badges) {
          if (
            !earnedIds.has(badge.id) &&
            (await this.verifyRequirement(transaction, studentId, badge))
          ) {
            eligible.push(badge);
          }
        }

        cursor = badges[badges.length - 1].id;
        if (badges.length < QUERY_BATCH_SIZE) {
          break;
        }
      }

      if (eligible.length > 0) {
        for (let offset = 0; offset < eligible.length; offset += QUERY_BATCH_SIZE) {
          await transaction.studentBadge.createMany({
            data: eligible
              .slice(offset, offset + QUERY_BATCH_SIZE)
              .map((badge) => ({ studentId, badgeId: badge.id })),
            skipDuplicates: true,
          });
        }
      }

      return {
        studentId,
        awarded: eligible,
        totalAwarded: eligible.length,
      };
    });
  }

  async getStudentShowcase(studentId: string, page = 1, limit = 20) {
    const student = await this.prisma.user.findUnique({
      where: { id: studentId },
      select: { id: true },
    });
    if (!student) {
      throw new NotFoundException('Student not found');
    }

    const pageNum = Math.max(1, page);
    const pageLimit = Math.min(MAX_PAGE_SIZE, Math.max(1, limit));
    const where = { studentId };

    const [badges, total] = await Promise.all([
      this.prisma.studentBadge.findMany({
        where,
        include: { badge: true },
        orderBy: { awardedAt: 'desc' },
        skip: (pageNum - 1) * pageLimit,
        take: pageLimit,
      }),
      this.prisma.studentBadge.count({ where }),
    ]);

    return {
      studentId,
      badges,
      meta: {
        total,
        page: pageNum,
        limit: pageLimit,
        totalPages: Math.ceil(total / pageLimit),
      },
    };
  }

  private async verifyRequirement(
    transaction: Prisma.TransactionClient,
    studentId: string,
    badge: Badge,
  ): Promise<boolean> {
    switch (badge.requirementType) {
      case BadgeRequirementType.LESSONS_COMPLETED: {
        const completedLessons = await transaction.lessonProgress.count({
          where: {
            completed: true,
            enrollment: { studentId },
          },
        });
        return completedLessons >= badge.requirementValue;
      }
      case BadgeRequirementType.COURSES_COMPLETED: {
        const completedCourses = await transaction.enrollment.count({
          where: {
            studentId,
            OR: [{ status: 'COMPLETED' }, { progressPercent: 100 }],
          },
        });
        return completedCourses >= badge.requirementValue;
      }
      case BadgeRequirementType.POINTS_EARNED: {
        const points = await transaction.userPoints.findUnique({
          where: { userId: studentId },
          select: { totalPoints: true },
        });
        return (points?.totalPoints ?? 0) >= badge.requirementValue;
      }
    }
  }
}
