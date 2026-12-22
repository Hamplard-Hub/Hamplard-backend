import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import { LeaderboardQueryDto, LeaderboardScope } from './dto/leaderboard-query.dto';
import { ShutdownAwareCron } from '../../common/shutdown/shutdown-aware-cron';

export interface LeaderboardEntry {
  userId: string;
  name: string;
  avatarUrl?: string | null;
  points: number;
  currentRank: number;
  previousRank: number | null;
  rankChange: number; // positive = moved up, negative = moved down, 0 = unchanged
}

@Injectable()
export class LeaderboardService extends ShutdownAwareCron {
  private readonly logger = new Logger(LeaderboardService.name);
  // Store previous rankings per scope/course for rank change calculation
  private previousRanksCache = new Map<string, Map<string, number>>();

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async getLeaderboard(query: LeaderboardQueryDto) {
    if (query.scope === LeaderboardScope.COURSE && !query.courseId) {
      throw new BadRequestException('courseId is required when scope is course');
    }

    const limit = query.limit && query.limit > 0 ? query.limit : 10;
    const page = query.page && query.page > 0 ? query.page : 1;

    const cacheKey = query.scope === LeaderboardScope.COURSE ? `course:${query.courseId}` : 'global';
    const previousRanks = this.previousRanksCache.get(cacheKey) || new Map<string, number>();

    const rankedStudents = await this.calculateStudentPoints(query.scope, query.courseId);

    const entries: LeaderboardEntry[] = rankedStudents.map((student, index) => {
      const currentRank = index + 1;
      const prevRank = previousRanks.has(student.userId) ? previousRanks.get(student.userId)! : null;
      const rankChange = prevRank !== null ? prevRank - currentRank : 0;

      return {
        userId: student.userId,
        name: student.name,
        avatarUrl: student.avatarUrl,
        points: student.points,
        currentRank,
        previousRank: prevRank,
        rankChange,
      };
    });

    const skip = (page - 1) * limit;
    const paginatedEntries = entries.slice(skip, skip + limit);

    return {
      data: paginatedEntries,
      total: entries.length,
      page,
      limit,
      scope: query.scope,
      courseId: query.courseId,
    };
  }

  @Cron(CronExpression.EVERY_HOUR)
  async handlePeriodicRecalculation() {
    return this.runCron('leaderboard recalculation', async () => {
      this.logger.log('Starting periodic leaderboard ranking recalculation...');
      await this.recalculateRankings();
      if (!this.isShuttingDown) {
        this.logger.log('Periodic leaderboard ranking recalculation completed.');
      }
    });
  }

  async recalculateRankings() {
    // 1. Recalculate Global rankings
    const globalRankings = await this.calculateStudentPoints(LeaderboardScope.GLOBAL);
    const globalRanksMap = new Map<string, number>();
    globalRankings.forEach((student, index) => {
      globalRanksMap.set(student.userId, index + 1);
    });
    this.previousRanksCache.set('global', globalRanksMap);

    // 2. Recalculate Course-level rankings
    const activeCourses = await this.prisma.course.findMany({
      select: { id: true },
    });

    for (const course of activeCourses) {
      if (this.isShuttingDown) break;
      const courseRankings = await this.calculateStudentPoints(LeaderboardScope.COURSE, course.id);
      const courseRanksMap = new Map<string, number>();
      courseRankings.forEach((student, index) => {
        courseRanksMap.set(student.userId, index + 1);
      });
      this.previousRanksCache.set(`course:${course.id}`, courseRanksMap);
    }

    return { status: 'recalculated', coursesCount: activeCourses.length };
  }

  private async calculateStudentPoints(
    scope: LeaderboardScope,
    courseId?: string,
  ): Promise<{ userId: string; name: string; avatarUrl?: string | null; points: number }[]> {
    const studentWhere: any = { role: 'STUDENT' };
    if (scope === LeaderboardScope.COURSE && courseId) {
      studentWhere.enrollments = { some: { courseId } };
    }

    const students = await this.prisma.user.findMany({
      where: studentWhere,
      select: {
        id: true,
        name: true,
        avatarUrl: true,
        stellarAddress: true,
        enrollments: {
          where: scope === LeaderboardScope.COURSE && courseId ? { courseId } : undefined,
          select: {
            status: true,
            progressPercent: true,
            lessonProgress: { where: { completed: true }, select: { id: true } },
          },
        },
        assignments: {
          where: { status: 'APPROVED' },
          select: { id: true },
        },
        examAttempts: {
          where: { passed: true },
          select: { score: true },
        },
      },
    });

    const studentPoints = students.map((s) => {
      let points = 0;
      // 10 pts per completed lesson
      s.enrollments.forEach((e) => {
        points += e.lessonProgress.length * 10;
        if (e.status === 'COMPLETED' || e.progressPercent === 100) {
          points += 100; // 100 bonus pts for course completion
        }
      });

      // 50 pts per approved assignment
      points += s.assignments.length * 50;

      // Score pts for passed exams
      s.examAttempts.forEach((attempt) => {
        points += attempt.score;
      });

      return {
        userId: s.id,
        name: s.name ?? s.stellarAddress,
        avatarUrl: s.avatarUrl,
        points,
      };
    });

    return studentPoints.sort((a, b) => b.points - a.points);
  }
}
