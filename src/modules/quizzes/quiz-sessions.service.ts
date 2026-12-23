import { ShutdownAwareCron } from '../../common/shutdown/shutdown-aware-cron';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { QuizSessionStatus } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { QuizAttemptsService, QuizAttemptResult } from './quiz-attempts.service';
import { SubmitSessionAnswersDto } from './dto/quiz-sessions.dto';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';

export { QuizSessionStatus };

export interface QuizSessionStatusResponse {
  sessionId: string;
  lessonId: string;
  userId: string;
  status: QuizSessionStatus;
  startTime: string;
  expiresAt: string;
  durationSeconds: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  isExpired: boolean;
  result?: QuizAttemptResult;
}

type QuizSessionRow = {
  id: string;
  lessonId: string;
  userId: string;
  startTime: Date;
  durationSeconds: number;
  expiresAt: Date;
  status: QuizSessionStatus;
  result: unknown;
  autoSubmitted: boolean;
};

@Injectable()
export class QuizSessionsService extends ShutdownAwareCron {
  private readonly logger = new Logger(QuizSessionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly quizAttemptsService: QuizAttemptsService,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
  ) {
    super();
  }

  /**
   * Starts a timed quiz session for a student (persisted so any instance
   * can query, submit, or auto-expire it).
   */
  async startSession(
    lessonId: string,
    userId: string,
  ): Promise<QuizSessionStatusResponse> {
    // Issue #238 — same enrollment / attempt-limit / cooldown gate as direct attempts.
    await this.quizAttemptsService.assertCanAttempt(lessonId, userId);

    const questionCount = await this.prisma.quizQuestion.count({
      where: { lessonId },
    });

    if (questionCount === 0) {
      throw new BadRequestException('This lesson has no quiz questions in the bank');
    }

    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      select: { quizDurationMinutes: true },
    });
    if (!lesson) {
      throw new NotFoundException(`Lesson ${lessonId} not found`);
    }

    const durationMinutes = lesson.quizDurationMinutes ?? 15;
    const durationSeconds = durationMinutes * 60;
    const startTime = new Date();
    const expiresAt = new Date(startTime.getTime() + durationSeconds * 1000);

    const session = (await this.prisma.quizSession.create({
      data: {
        lessonId,
        userId,
        startTime,
        durationSeconds,
        expiresAt,
        status: QuizSessionStatus.IN_PROGRESS,
      },
    })) as unknown as QuizSessionRow;

    this.logger.log(`Started quiz session ${session.id} for user ${userId} on lesson ${lessonId}`);

    return this.buildStatusResponse(session);
  }

  /**
   * Provides time-remaining and current status of a quiz session.
   */
  async getSessionStatus(
    sessionId: string,
    userId: string,
  ): Promise<QuizSessionStatusResponse> {
    const session = await this.loadOwnedSession(sessionId, userId);
    const current = await this.persistExpirationIfElapsed(session);
    return this.buildStatusResponse(current);
  }

  /**
   * Validates remaining time and submits answers for evaluation.
   */
  async submitSession(
    sessionId: string,
    userId: string,
    dto: SubmitSessionAnswersDto,
  ): Promise<QuizSessionStatusResponse> {
    const session = await this.loadOwnedSession(sessionId, userId);
    const current = await this.persistExpirationIfElapsed(session);

    if (current.status === QuizSessionStatus.EXPIRED) {
      throw new BadRequestException('Quiz session has expired and cannot accept new submissions');
    }

    if (current.status === QuizSessionStatus.COMPLETED) {
      throw new BadRequestException('Quiz session has already been completed');
    }

    const result = await this.quizAttemptsService.submitQuizAttempt(
      current.lessonId,
      { answers: dto.answers },
      userId,
    );

    const updated = (await this.prisma.quizSession.update({
      where: { id: sessionId },
      data: {
        status: QuizSessionStatus.COMPLETED,
        result: result as any,
      },
    })) as unknown as QuizSessionRow;

    this.logger.log(`Session ${sessionId} completed by user ${userId} with score ${result.scorePercentage}%`);

    return this.buildStatusResponse(updated);
  }

  /**
   * Auto-submits a quiz session on timeout.
   */
  private async autoSubmitSession(
    sessionId: string,
    userId: string,
  ): Promise<QuizSessionStatusResponse> {
    const session = await this.loadOwnedSession(sessionId, userId);

    if (
      session.status !== QuizSessionStatus.IN_PROGRESS ||
      new Date() < session.expiresAt
    ) {
      return this.buildStatusResponse(session);
    }

    let result: QuizAttemptResult;
    try {
      result = await this.quizAttemptsService.submitQuizAttempt(
        session.lessonId,
        { answers: [] },
        userId,
      );
    } catch (error) {
      // Access revoked or attempt limit hit since the session started:
      // close the session without grading so the sweep doesn't retry forever.
      if (!(error instanceof ForbiddenException)) throw error;
      const closed = (await this.prisma.quizSession.update({
        where: { id: sessionId },
        data: { status: QuizSessionStatus.EXPIRED, autoSubmitted: true },
      })) as unknown as QuizSessionRow;
      this.logger.warn(`Session ${sessionId} expired without grading: ${error.message}`);
      return this.buildStatusResponse(closed);
    }

    const updated = (await this.prisma.quizSession.update({
      where: { id: sessionId },
      data: {
        status: QuizSessionStatus.EXPIRED,
        autoSubmitted: true,
        result: result as any,
      },
    })) as unknown as QuizSessionRow;

    this.logger.log(`Session ${sessionId} auto-submitted due to timeout for user ${userId}`);

    return this.buildStatusResponse(updated);
  }

  /**
   * Cron task running every minute to auto-submit expired sessions.
   * Queries only IN_PROGRESS, expired rows so any instance can expire
   * sessions started elsewhere.
   * Issue #579: Use distributed lock to prevent duplicate runs across instances
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async handleAutoSubmitOnTimeout(): Promise<void> {
    await this.runCron('handleAutoSubmitOnTimeout', async () => {
      const doSubmit = async () => {
        return this.lockService.withLock('quiz-auto-submit', 1 * 60 * 1000, async () => {
          const expired = (await this.prisma.quizSession.findMany({
            where: {
              status: QuizSessionStatus.IN_PROGRESS,
              expiresAt: { lte: new Date() },
            },
            take: 100,
          })) as unknown as QuizSessionRow[];

          for (const session of expired) {
            try {
              await this.autoSubmitSession(session.id, session.userId);
            } catch (error) {
              this.logger.error(`Failed to auto-submit expired session ${session.id}`, error as Error);
            }
          }
        });
      };

      if (this.cronMonitor) {
        return this.cronMonitor.run('quiz-auto-submit', doSubmit);
      }
      return doSubmit();
      });
  }

  private async loadOwnedSession(
    sessionId: string,
    userId: string,
  ): Promise<QuizSessionRow> {
    const session = (await this.prisma.quizSession.findUnique({
      where: { id: sessionId },
    })) as unknown as QuizSessionRow | null;

    if (!session) {
      throw new NotFoundException('Quiz session not found');
    }

    if (session.userId !== userId) {
      throw new ForbiddenException('You do not have access to this quiz session');
    }

    return session;
  }

  private async persistExpirationIfElapsed(
    session: QuizSessionRow,
  ): Promise<QuizSessionRow> {
    if (session.status === QuizSessionStatus.IN_PROGRESS && new Date() >= session.expiresAt) {
      const updated = (await this.prisma.quizSession.update({
        where: { id: session.id },
        data: { status: QuizSessionStatus.EXPIRED },
      })) as unknown as QuizSessionRow;
      return updated;
    }
    return session;
  }

  private buildStatusResponse(session: QuizSessionRow): QuizSessionStatusResponse {
    const now = new Date();
    const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - session.startTime.getTime()) / 1000));
    const remainingSeconds = Math.max(0, Math.floor((session.expiresAt.getTime() - now.getTime()) / 1000));
    const isExpired = session.status === QuizSessionStatus.EXPIRED || now >= session.expiresAt;

    return {
      sessionId: session.id,
      lessonId: session.lessonId,
      userId: session.userId,
      status: session.status,
      startTime: session.startTime.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      durationSeconds: session.durationSeconds,
      elapsedSeconds,
      remainingSeconds,
      isExpired,
      result: (session.result as QuizAttemptResult | null) ?? undefined,
    };
  }
}
