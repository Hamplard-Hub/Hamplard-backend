import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CertificatesService } from '../certificates/certificates.service';
import { CreateExamDto } from './dto/create-exam.dto';
import { UpdateExamDto } from './dto/update-exam.dto';
import { SubmitExamDto } from './dto/submit-exam.dto';
import { EnrollmentStatus, Prisma, UserRole } from '@prisma/client';

/** Authenticated caller requesting an exam. */
export interface ExamViewer {
  id: string;
  stellarAddress?: string | null;
  role: UserRole;
}

@Injectable()
export class ExamsService {
  private readonly logger = new Logger(ExamsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * Create or update exam for a course (instructor operation).
   */
  async createOrUpdateExam(instructorId: string, dto: CreateExamDto) {
    const course = await this.prisma.course.findUnique({
      where: { id: dto.courseId },
      include: { instructor: true },
    });

    if (!course) {
      throw new NotFoundException('Course not found');
    }

    if (course.instructor.id !== instructorId && course.instructorAddress !== instructorId) {
      throw new ForbiddenException('Only the course instructor can manage exams');
    }

    const existingExam = await this.prisma.exam.findUnique({
      where: { courseId: dto.courseId },
    });

    if (existingExam) {
      return this.prisma.exam.update({
        where: { id: existingExam.id },
        data: {
          title: dto.title,
          description: dto.description,
          passingScore: dto.passingScore ?? existingExam.passingScore,
          cooldownHours: dto.cooldownHours ?? existingExam.cooldownHours,
          questions: dto.questions as any,
        },
      });
    }

    return this.prisma.exam.create({
      data: {
        courseId: dto.courseId,
        title: dto.title,
        description: dto.description,
        passingScore: dto.passingScore ?? 70,
        cooldownHours: dto.cooldownHours ?? 24,
        questions: dto.questions as any,
      },
    });
  }

  /**
   * Update an existing exam (course owner or admin).
   * When student attempts already exist, increments the exam version so prior
   * attempt history stays tied to the version the student took (#487).
   */
  async updateExam(
    examId: string,
    dto: UpdateExamDto,
    userId: string,
    userRole?: UserRole,
    stellarAddress?: string | null,
  ) {
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      include: {
        course: { include: { instructor: true } },
      },
    });

    if (!exam) {
      throw new NotFoundException('Exam not found');
    }

    const isAdmin = userRole === UserRole.ADMIN;
    const isOwner =
      exam.course?.instructor?.id === userId ||
      exam.course?.instructorAddress === userId ||
      (!!stellarAddress && exam.course?.instructorAddress === stellarAddress);

    if (!isAdmin && !isOwner) {
      throw new ForbiddenException('Only the course instructor or an admin can update this exam');
    }

    const hasChanges =
      dto.title !== undefined ||
      dto.description !== undefined ||
      dto.passingScore !== undefined ||
      dto.cooldownHours !== undefined ||
      dto.questions !== undefined;

    if (!hasChanges) {
      throw new BadRequestException('Provide at least one exam field to update');
    }

    if (dto.questions !== undefined && dto.questions.length === 0) {
      throw new BadRequestException('Exam must contain at least one question');
    }

    const existingAttempt = await this.prisma.examAttempt.findFirst({
      where: { examId },
      select: { id: true },
    });

    const nextVersion = existingAttempt ? (exam.version ?? 1) + 1 : (exam.version ?? 1);

    return this.prisma.exam.update({
      where: { id: examId },
      data: {
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.passingScore !== undefined && { passingScore: dto.passingScore }),
        ...(dto.cooldownHours !== undefined && { cooldownHours: dto.cooldownHours }),
        ...(dto.questions !== undefined && { questions: dto.questions as any }),
        version: nextVersion,
      },
    });
  }

  /**
   * Get exam by courseId (issue #235).
   * Course owner / ADMIN get the full answer key; everyone else must be
   * enrolled and receives questions without correctAnswer/explanation.
   */
  async getExamByCourse(courseId: string, user: ExamViewer) {
    const exam = await this.prisma.exam.findUnique({
      where: { courseId },
      include: { course: { select: { instructorAddress: true } } },
    });
    if (!exam) {
      throw new NotFoundException('Exam not found for this course');
    }

    const { course, ...examData } = exam;
    const isAdmin = user.role === UserRole.ADMIN;
    const isOwner =
      (!!user.stellarAddress && course?.instructorAddress === user.stellarAddress) ||
      course?.instructorAddress === user.id;

    if (isAdmin || isOwner) {
      return examData;
    }

    const enrollment = await this.prisma.enrollment.findUnique({
      where: { studentId_courseId: { studentId: user.id, courseId } },
      select: { status: true },
    });
    if (!enrollment || enrollment.status === EnrollmentStatus.REFUNDED) {
      throw new ForbiddenException('You must be enrolled in this course to view its exam');
    }

    return { ...examData, questions: this.sanitizeQuestions(examData.questions) };
  }

  /** Removes answer-key fields from the stored exam questions JSON. */
  private sanitizeQuestions(questions: Prisma.JsonValue): Prisma.JsonValue {
    if (!Array.isArray(questions)) return [];
    return questions.map((q) => {
      if (!q || typeof q !== 'object' || Array.isArray(q)) return q;
      const sanitized = { ...(q as Prisma.JsonObject) };
      delete sanitized.correctAnswer;
      delete sanitized.explanation;
      return sanitized;
    });
  }

  async getExamById(examId: string) {
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
    });
    if (!exam) {
      throw new NotFoundException('Exam not found');
    }
    return exam;
  }

  /**
   * Check if a student is eligible to take the exam.
   * `db` lets submitExam run the check inside its locked transaction.
   */
  async checkEligibility(
    studentId: string,
    examId: string,
    db: Prisma.TransactionClient = this.prisma,
  ) {
    const exam = await this.getExamById(examId);

    // Verify course enrollment & completion progress
    const enrollment = await db.enrollment.findUnique({
      where: {
        studentId_courseId: {
          studentId,
          courseId: exam.courseId,
        },
      },
    });

    if (!enrollment) {
      return {
        eligible: false,
        reason: 'Student is not enrolled in this course',
      };
    }

    if (enrollment.progressPercent < 100 && enrollment.status !== 'COMPLETED') {
      return {
        eligible: false,
        reason: 'Course lessons must be 100% completed prior to taking the certification exam',
      };
    }

    // Check last attempt and retake cooldown
    const lastAttempt = await db.examAttempt.findFirst({
      where: { examId, studentId },
      orderBy: { attemptedAt: 'desc' },
    });

    if (lastAttempt) {
      if (lastAttempt.passed) {
        return {
          eligible: false,
          reason: 'Student has already passed this exam',
          passed: true,
        };
      }

      const now = new Date();
      const cooldownEnd = new Date(
        lastAttempt.attemptedAt.getTime() + exam.cooldownHours * 60 * 60 * 1000,
      );

      if (now < cooldownEnd) {
        const remainingMinutes = Math.ceil(
          (cooldownEnd.getTime() - now.getTime()) / (60 * 1000),
        );
        return {
          eligible: false,
          reason: `Retake cooldown in effect. Please try again in ${remainingMinutes} minutes`,
          cooldownEndsAt: cooldownEnd,
          remainingMinutes,
        };
      }
    }

    return { eligible: true };
  }

  /**
   * Submit an exam attempt, validate passing score, and track history.
   */
  async submitExam(studentId: string, examId: string, dto: SubmitExamDto) {
    const result = await this.prisma.$transaction(async (tx) => {
      // Serialise submissions per student and exam: a parallel request waits here,
      // then sees the attempt recorded by the first one and hits the cooldown.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${studentId}::text), hashtext(${examId}::text))`;
      return this.recordAttempt(tx, studentId, examId, dto);
    });

    if (result.passed) {
      try {
        const certificatesService = this.moduleRef.get(CertificatesService, { strict: false });
        if (certificatesService) {
          const exam = await this.prisma.exam.findUnique({ where: { id: examId } });
          if (exam) {
            const enrollment = await this.prisma.enrollment.findUnique({
              where: { studentId_courseId: { studentId, courseId: exam.courseId } },
            });
            if (enrollment && enrollment.status === 'COMPLETED') {
              await certificatesService.issueAutomatic(studentId, exam.courseId);
            }
          }
        }
      } catch (err: any) {
        this.logger.warn(`Could not automatically issue certificate on exam pass: ${err.message}`);
      }
    }

    return result;
  }

  private async recordAttempt(
    tx: Prisma.TransactionClient,
    studentId: string,
    examId: string,
    dto: SubmitExamDto,
  ) {
    const eligibility = await this.checkEligibility(studentId, examId, tx);
    if (!eligibility.eligible) {
      throw new ForbiddenException(eligibility.reason);
    }

    const exam = await this.getExamById(examId);
    const questions: any[] = (exam.questions as any[]) || [];

    if (questions.length === 0) {
      throw new BadRequestException('Exam contains no questions');
    }

    let earnedPoints = 0;
    let totalPoints = 0;

    questions.forEach((q) => {
      const qPoints = q.points || 1;
      totalPoints += qPoints;
      const studentAnswer = dto.answers[q.id];

      if (studentAnswer !== undefined && studentAnswer !== null && q.correctAnswer != null) {
        // Compare as trimmed strings and as sets, so "1" matches 1 and the
        // order of a multi-select answer doesn't matter.
        const toSet = (v: unknown) =>
          new Set((Array.isArray(v) ? v : [v]).map((a) => String(a).trim()));
        const correctAnswers = toSet(q.correctAnswer);
        const answersProvided = toSet(studentAnswer);

        const isCorrect =
          correctAnswers.size === answersProvided.size &&
          [...correctAnswers].every((val) => answersProvided.has(val));

        if (isCorrect) {
          earnedPoints += qPoints;
        }
      }
    });

    const scorePercentage = Math.round((earnedPoints / (totalPoints || 1)) * 100);
    const passed = scorePercentage >= exam.passingScore;

    const attempt = await tx.examAttempt.create({
      data: {
        examId,
        studentId,
        examVersion: exam.version ?? 1,
        score: scorePercentage,
        passed,
        answers: dto.answers as any,
      },
    });

    this.logger.log(
      `Exam attempt recorded: Exam ${examId}, Student ${studentId}, Score ${scorePercentage}%, Passed: ${passed}`,
    );

    return {
      attemptId: attempt.id,
      score: scorePercentage,
      passingScore: exam.passingScore,
      passed,
      attemptedAt: attempt.attemptedAt,
    };
  }

  /**
   * Track attempt history for a student.
   */
  async getAttemptHistory(studentId: string, examId: string) {
    return this.prisma.examAttempt.findMany({
      where: { studentId, examId },
      orderBy: { attemptedAt: 'desc' },
    });
  }

  /**
   * Check if a student has passed the exam for a given course.
   */
  async hasPassedExam(studentId: string, courseId: string): Promise<boolean> {
    const exam = await this.prisma.exam.findUnique({
      where: { courseId },
    });

    if (!exam) {
      // If course has no exam, default to true (exam not required)
      return true;
    }

    const passedAttempt = await this.prisma.examAttempt.findFirst({
      where: {
        examId: exam.id,
        studentId,
        passed: true,
      },
    });

    return !!passedAttempt;
  }

  /**
   * Delete an exam for a course (instructor-owner or admin operation).
   */
  async deleteExam(examId: string, userId: string, userRole?: UserRole) {
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      include: {
        course: { include: { instructor: true } },
      },
    });

    if (!exam) {
      throw new NotFoundException('Exam not found');
    }

    const isAdmin = userRole === UserRole.ADMIN;
    const isOwner =
      exam.course?.instructor?.id === userId ||
      exam.course?.instructorAddress === userId;

    if (!isAdmin && !isOwner) {
      throw new ForbiddenException('Only the course instructor or an admin can delete this exam');
    }

    const existingAttempt = await this.prisma.examAttempt.findFirst({
      where: { examId },
    });

    if (existingAttempt) {
      throw new BadRequestException('Cannot delete exam with existing student attempts');
    }

    return this.prisma.exam.delete({
      where: { id: examId },
    });
  }
}
