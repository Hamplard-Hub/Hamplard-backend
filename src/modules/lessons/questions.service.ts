import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateQuestionDto } from './dto/create-question.dto';
import { CreateAnswerDto } from './dto/create-answer.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { UpdateAnswerDto } from './dto/update-answer.dto';
import { UserRole } from '@prisma/client';

@Injectable()
export class QuestionsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Post a question on a lesson.
   * Restricts asking to enrolled students, course instructor, or admin.
   */
  async createQuestion(
    lessonId: string,
    authorId: string,
    userRole: UserRole | undefined,
    dto: CreateQuestionDto,
  ) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: {
        module: {
          include: {
            course: { include: { instructor: true } },
          },
        },
      },
    });

    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    const course = lesson.module.course;
    const isInstructor =
      course.instructor?.id === authorId ||
      course.instructorAddress === authorId;
    const isAdmin = userRole === UserRole.ADMIN;

    if (!isInstructor && !isAdmin) {
      const enrollment = await this.prisma.enrollment.findUnique({
        where: {
          studentId_courseId: {
            studentId: authorId,
            courseId: course.id,
          },
        },
      });

      if (!enrollment && !lesson.isFree) {
        throw new ForbiddenException(
          'You must be enrolled in this course to ask a question',
        );
      }
    }

    return this.prisma.question.create({
      data: {
        lessonId,
        authorId,
        title: dto.title,
        content: dto.content,
      },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
      },
    });
  }

  /**
   * List questions for a lesson (paginated).
   */
  async getQuestionsByLesson(lessonId: string, page = 1, limit = 20) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
    });

    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    const where = { lessonId, deletedAt: null };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.question.findMany({
        where,
        include: {
          author: { select: { id: true, name: true, avatarUrl: true } },
          answers: {
            where: { deletedAt: null },
            include: {
              author: { select: { id: true, name: true, avatarUrl: true } },
            },
            orderBy: [{ isBestAnswer: 'desc' }, { createdAt: 'asc' }],
          },
          _count: { select: { answers: { where: { deletedAt: null } } } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.question.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get a single question thread with its non-deleted answers.
   */
  async getQuestionThread(questionId: string) {
    const question = await this.prisma.question.findUnique({
      where: { id: questionId },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
        answers: {
          where: { deletedAt: null },
          include: {
            author: { select: { id: true, name: true, avatarUrl: true } },
          },
          orderBy: [{ isBestAnswer: 'desc' }, { createdAt: 'asc' }],
        },
      },
    });

    if (!question || question.deletedAt) {
      throw new NotFoundException('Question not found');
    }

    return question;
  }

  /**
   * Edit a question authored by the caller.
   */
  async updateQuestion(
    questionId: string,
    userId: string,
    dto: UpdateQuestionDto,
  ) {
    if (dto.title === undefined && dto.content === undefined) {
      throw new BadRequestException('Provide title or content to update');
    }

    const question = await this.prisma.question.findUnique({
      where: { id: questionId },
    });

    if (!question || question.deletedAt) {
      throw new NotFoundException('Question not found');
    }

    if (question.authorId !== userId) {
      throw new ForbiddenException('You can only edit your own questions');
    }

    return this.prisma.question.update({
      where: { id: questionId },
      data: {
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.content !== undefined && { content: dto.content }),
        editedAt: new Date(),
      },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
      },
    });
  }

  /**
   * Soft-delete a question (author or admin).
   */
  async deleteQuestion(
    questionId: string,
    userId: string,
    userRole?: UserRole,
  ) {
    const question = await this.prisma.question.findUnique({
      where: { id: questionId },
    });

    if (!question || question.deletedAt) {
      throw new NotFoundException('Question not found');
    }

    if (question.authorId !== userId && userRole !== UserRole.ADMIN) {
      throw new ForbiddenException('You can only delete your own questions');
    }

    const deletedAt = new Date();
    await this.prisma.question.update({
      where: { id: questionId },
      data: { deletedAt },
    });

    return { message: 'Question deleted', id: questionId, deletedAt };
  }

  /**
   * Post an answer to a question.
   * Restricts answering to enrolled students, course instructor, or admin.
   */
  async createAnswer(
    questionId: string,
    authorId: string,
    userRole: UserRole | undefined,
    dto: CreateAnswerDto,
  ) {
    const question = await this.prisma.question.findUnique({
      where: { id: questionId },
      include: {
        lesson: {
          include: {
            module: {
              include: {
                course: { include: { instructor: true } },
              },
            },
          },
        },
      },
    });

    if (!question || question.deletedAt) {
      throw new NotFoundException('Question not found');
    }

    const course = question.lesson.module.course;
    const isInstructor =
      course.instructor?.id === authorId ||
      course.instructorAddress === authorId;
    const isAdmin = userRole === UserRole.ADMIN;

    if (!isInstructor && !isAdmin) {
      const enrollment = await this.prisma.enrollment.findUnique({
        where: {
          studentId_courseId: {
            studentId: authorId,
            courseId: course.id,
          },
        },
      });

      if (!enrollment && !question.lesson.isFree) {
        throw new ForbiddenException(
          'You must be enrolled in this course to answer a question',
        );
      }
    }

    return this.prisma.answer.create({
      data: {
        questionId,
        authorId,
        content: dto.content,
      },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
      },
    });
  }

  /**
   * Edit an answer authored by the caller.
   */
  async updateAnswer(answerId: string, userId: string, dto: UpdateAnswerDto) {
    const answer = await this.prisma.answer.findUnique({
      where: { id: answerId },
      include: { question: { select: { deletedAt: true } } },
    });

    if (!answer || answer.deletedAt || answer.question?.deletedAt) {
      throw new NotFoundException('Answer not found');
    }

    if (answer.authorId !== userId) {
      throw new ForbiddenException('You can only edit your own answers');
    }

    return this.prisma.answer.update({
      where: { id: answerId },
      data: {
        content: dto.content,
        editedAt: new Date(),
      },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
      },
    });
  }

  /**
   * Soft-delete an answer (author or admin).
   */
  async deleteAnswer(answerId: string, userId: string, userRole?: UserRole) {
    const answer = await this.prisma.answer.findUnique({
      where: { id: answerId },
    });

    if (!answer || answer.deletedAt) {
      throw new NotFoundException('Answer not found');
    }

    if (answer.authorId !== userId && userRole !== UserRole.ADMIN) {
      throw new ForbiddenException('You can only delete your own answers');
    }

    const deletedAt = new Date();
    await this.prisma.answer.update({
      where: { id: answerId },
      data: { deletedAt, isBestAnswer: false },
    });

    return { message: 'Answer deleted', id: answerId, deletedAt };
  }

  /**
   * Mark an answer as the best answer.
   * Only the course instructor or an admin can mark it.
   */
  async markBestAnswer(answerId: string, userId: string, userRole?: UserRole) {
    const answer = await this.prisma.answer.findUnique({
      where: { id: answerId },
      include: {
        question: {
          include: {
            lesson: {
              include: {
                module: {
                  include: {
                    course: { include: { instructor: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!answer || answer.deletedAt || answer.question?.deletedAt) {
      throw new NotFoundException('Answer not found');
    }

    const course = answer.question.lesson.module.course;
    const isInstructor =
      course.instructor?.id === userId ||
      course.instructorAddress === userId;
    const isAdmin = userRole === UserRole.ADMIN;

    if (!isInstructor && !isAdmin) {
      throw new ForbiddenException(
        'Only the course instructor or an admin can mark an answer as the best answer',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.answer.updateMany({
        where: { questionId: answer.questionId, isBestAnswer: true },
        data: { isBestAnswer: false },
      });

      return tx.answer.update({
        where: { id: answerId },
        data: { isBestAnswer: true },
        include: {
          author: { select: { id: true, name: true, avatarUrl: true } },
        },
      });
    });
  }
}
