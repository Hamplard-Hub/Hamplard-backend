import { Test, TestingModule } from '@nestjs/testing';
import { QuestionsService } from './questions.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';

describe('QuestionsService', () => {
  let service: QuestionsService;

  const mockPrisma = {
    lesson: {
      findUnique: jest.fn(),
    },
    question: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    answer: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    enrollment: {
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const mockLesson = {
    id: 'lesson-1',
    title: 'Intro Lesson',
    isFree: false,
    module: {
      id: 'module-1',
      courseId: 'course-1',
      course: {
        id: 'course-1',
        title: 'Master Course',
        instructor: { id: 'instructor-1' },
        instructorAddress: 'GINSTR',
      },
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuestionsService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<QuestionsService>(QuestionsService);
    jest.clearAllMocks();
  });

  describe('createQuestion', () => {
    const dto = {
      title: 'How does this work?',
      content: 'I need some help understanding step 2.',
    };

    it('allows an enrolled student to ask a question', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(mockLesson);
      mockPrisma.enrollment.findUnique.mockResolvedValue({ id: 'enroll-1' });
      mockPrisma.question.create.mockResolvedValue({
        id: 'q-1',
        lessonId: 'lesson-1',
        authorId: 'student-1',
        ...dto,
      });

      const result = await service.createQuestion(
        'lesson-1',
        'student-1',
        UserRole.STUDENT,
        dto,
      );

      expect(result.id).toBe('q-1');
      expect(mockPrisma.question.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            lessonId: 'lesson-1',
            authorId: 'student-1',
            title: dto.title,
            content: dto.content,
          }),
        }),
      );
    });

    it('allows the course instructor to ask a question without enrollment check', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(mockLesson);
      mockPrisma.question.create.mockResolvedValue({
        id: 'q-1',
        lessonId: 'lesson-1',
        authorId: 'instructor-1',
        ...dto,
      });

      const result = await service.createQuestion(
        'lesson-1',
        'instructor-1',
        UserRole.INSTRUCTOR,
        dto,
      );

      expect(result.id).toBe('q-1');
      expect(mockPrisma.enrollment.findUnique).not.toHaveBeenCalled();
    });

    it('allows an admin to ask a question without enrollment check', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(mockLesson);
      mockPrisma.question.create.mockResolvedValue({
        id: 'q-1',
        lessonId: 'lesson-1',
        authorId: 'admin-1',
        ...dto,
      });

      const result = await service.createQuestion(
        'lesson-1',
        'admin-1',
        UserRole.ADMIN,
        dto,
      );

      expect(result.id).toBe('q-1');
      expect(mockPrisma.enrollment.findUnique).not.toHaveBeenCalled();
    });

    it('allows questions on free preview lessons even if not enrolled', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue({
        ...mockLesson,
        isFree: true,
      });
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);
      mockPrisma.question.create.mockResolvedValue({
        id: 'q-1',
        ...dto,
      });

      const result = await service.createQuestion(
        'lesson-1',
        'student-anon',
        UserRole.STUDENT,
        dto,
      );

      expect(result.id).toBe('q-1');
    });

    it('throws ForbiddenException if non-enrolled user posts on paid lesson', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(mockLesson);
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      await expect(
        service.createQuestion('lesson-1', 'student-2', UserRole.STUDENT, dto),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws NotFoundException if lesson does not exist', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(null);

      await expect(
        service.createQuestion('missing-lesson', 'student-1', UserRole.STUDENT, dto),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('getQuestionsByLesson', () => {
    it('returns paginated list of questions', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue({ id: 'lesson-1' });
      const questions = [
        { id: 'q-1', title: 'Q1', answers: [] },
        { id: 'q-2', title: 'Q2', answers: [] },
      ];
      mockPrisma.$transaction.mockResolvedValue([questions, 2]);

      const result = await service.getQuestionsByLesson('lesson-1', 1, 10);
      expect(result.data).toHaveLength(2);
      expect(result.meta.total).toBe(2);
      expect(result.meta.totalPages).toBe(1);
    });

    it('throws NotFoundException if lesson not found', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(null);

      await expect(
        service.getQuestionsByLesson('missing-lesson'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('createAnswer', () => {
    const dto = { content: 'Here is the solution to your question.' };
    const mockQuestion = {
      id: 'q-1',
      authorId: 'student-1',
      lesson: mockLesson,
    };

    it('allows an enrolled student to answer a question', async () => {
      mockPrisma.question.findUnique.mockResolvedValue(mockQuestion);
      mockPrisma.enrollment.findUnique.mockResolvedValue({ id: 'enroll-2' });
      mockPrisma.answer.create.mockResolvedValue({
        id: 'ans-1',
        questionId: 'q-1',
        authorId: 'student-2',
        ...dto,
      });

      const result = await service.createAnswer(
        'q-1',
        'student-2',
        UserRole.STUDENT,
        dto,
      );

      expect(result.id).toBe('ans-1');
    });

    it('throws ForbiddenException if non-enrolled user answers on paid lesson', async () => {
      mockPrisma.question.findUnique.mockResolvedValue(mockQuestion);
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      await expect(
        service.createAnswer('q-1', 'student-non-enrolled', UserRole.STUDENT, dto),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws NotFoundException if question does not exist', async () => {
      mockPrisma.question.findUnique.mockResolvedValue(null);

      await expect(
        service.createAnswer('missing-q', 'student-1', UserRole.STUDENT, dto),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('markBestAnswer', () => {
    const mockAnswer = {
      id: 'ans-1',
      questionId: 'q-1',
      authorId: 'student-2',
      isBestAnswer: false,
      question: {
        id: 'q-1',
        authorId: 'author-1',
      },
    };

    it('allows the question author to mark an answer as the best answer', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue(mockAnswer);
      mockPrisma.$transaction.mockImplementation(async (cb) => {
        const tx = {
          answer: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn().mockResolvedValue({ ...mockAnswer, isBestAnswer: true }),
          },
        };
        return cb(tx);
      });

      const result = await service.markBestAnswer('ans-1', 'author-1', UserRole.STUDENT);
      expect(result.isBestAnswer).toBe(true);
    });

    it('allows an admin to mark an answer as the best answer', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue(mockAnswer);
      mockPrisma.$transaction.mockImplementation(async (cb) => {
        const tx = {
          answer: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn().mockResolvedValue({ ...mockAnswer, isBestAnswer: true }),
          },
        };
        return cb(tx);
      });

      const result = await service.markBestAnswer('ans-1', 'admin-user', UserRole.ADMIN);
      expect(result.isBestAnswer).toBe(true);
    });

    it('allows the course instructor to mark an answer as the best answer', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue({
        ...mockAnswer,
        question: {
          id: 'q-1',
          authorId: 'author-1',
          lesson: mockLesson,
        },
      });
      mockPrisma.$transaction.mockImplementation(async (cb) => {
        const tx = {
          answer: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            update: jest.fn().mockResolvedValue({ ...mockAnswer, isBestAnswer: true }),
          },
        };
        return cb(tx);
      });

      const result = await service.markBestAnswer(
        'ans-1',
        'instructor-1',
        UserRole.INSTRUCTOR,
      );
      expect(result.isBestAnswer).toBe(true);
    });

    it('throws ForbiddenException if a user other than author or admin tries to mark best answer', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue(mockAnswer);

      await expect(
        service.markBestAnswer('ans-1', 'random-user', UserRole.STUDENT),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws NotFoundException if answer not found', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue(null);

      await expect(
        service.markBestAnswer('missing-ans', 'author-1', UserRole.STUDENT),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('unified permission rules', () => {
    const dto = {
      title: 'Question title',
      content: 'Question content',
    };

    it('enforces enrollment for asking questions on paid lessons', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(mockLesson);
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      await expect(
        service.createQuestion('lesson-1', 'student-1', UserRole.STUDENT, dto),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.enrollment.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId_courseId: {
              userId: 'student-1',
              courseId: 'course-1',
            },
          }),
        }),
      );
    });

    it('enforces enrollment for answering questions on paid lessons', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        lesson: mockLesson,
      });
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      await expect(
        service.createAnswer(
          'q-1',
          'student-2',
          UserRole.STUDENT,
          { content: 'Answer content' },
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.enrollment.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId_courseId: {
              userId: 'student-2',
              courseId: 'course-1',
            },
          }),
        }),
      );
    });

    it('allows the course instructor to answer without enrollment check', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        lesson: mockLesson,
      });
      mockPrisma.answer.create.mockResolvedValue({
        id: 'ans-1',
        questionId: 'q-1',
        authorId: 'instructor-1',
        content: 'Instructor answer',
      });

      const result = await service.createAnswer(
        'q-1',
        'instructor-1',
        UserRole.INSTRUCTOR,
        { content: 'Instructor answer' },
      );

      expect(result.id).toBe('ans-1');
      expect(mockPrisma.enrollment.findUnique).not.toHaveBeenCalled();
    });

    it('allows an admin to answer without enrollment check', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        lesson: mockLesson,
      });
      mockPrisma.answer.create.mockResolvedValue({
        id: 'ans-1',
        questionId: 'q-1',
        authorId: 'admin-1',
        content: 'Admin answer',
      });

      const result = await service.createAnswer(
        'q-1',
        'admin-1',
        UserRole.ADMIN,
        { content: 'Admin answer' },
      );

      expect(result.id).toBe('ans-1');
      expect(mockPrisma.enrollment.findUnique).not.toHaveBeenCalled();
    });

    it('does not allow an instructor of a different course to mark best answer', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue({
        id: 'ans-1',
        questionId: 'q-1',
        authorId: 'student-2',
        isBestAnswer: false,
        question: {
          id: 'q-1',
          authorId: 'author-1',
          lesson: mockLesson,
        },
      });

      await expect(
        service.markBestAnswer('ans-1', 'other-instructor', UserRole.INSTRUCTOR),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('edit and soft-delete (Issue #488)', () => {
    it('edits a question authored by caller and sets editedAt', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        title: 'Old title',
        content: 'Old body',
        deletedAt: null,
      });
      mockPrisma.question.update.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        title: 'New title',
        content: 'Old body',
        editedAt: new Date(),
      });

      const result = await service.updateQuestion('q-1', 'student-1', {
        title: 'New title',
      });

      expect(mockPrisma.question.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'q-1' },
          data: expect.objectContaining({
            title: 'New title',
            editedAt: expect.any(Date),
          }),
        }),
      );
      expect(result.title).toBe('New title');
    });

    it('rejects editing another user question with ForbiddenException', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        deletedAt: null,
      });

      await expect(
        service.updateQuestion('q-1', 'other-user', { title: 'Hacked title' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('soft-deletes a question for its author or admin', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        authorId: 'student-1',
        deletedAt: null,
      });
      mockPrisma.question.update.mockResolvedValue({
        id: 'q-1',
        deletedAt: new Date(),
      });

      const result = await service.deleteQuestion('q-1', 'student-1', UserRole.STUDENT);
      expect(mockPrisma.question.update).toHaveBeenCalledWith({
        where: { id: 'q-1' },
        data: { deletedAt: expect.any(Date) },
      });
      expect(result.message).toBe('Question deleted');
    });

    it('edits and soft-deletes an answer for its author', async () => {
      mockPrisma.answer.findUnique.mockResolvedValue({
        id: 'ans-1',
        authorId: 'student-2',
        deletedAt: null,
        question: { deletedAt: null },
      });
      mockPrisma.answer.update.mockResolvedValue({
        id: 'ans-1',
        content: 'Updated answer',
        editedAt: new Date(),
      });

      const edited = await service.updateAnswer('ans-1', 'student-2', {
        content: 'Updated answer',
      });
      expect(edited.content).toBe('Updated answer');

      const deleted = await service.deleteAnswer('ans-1', 'student-2', UserRole.STUDENT);
      expect(deleted.message).toBe('Answer deleted');
      expect(mockPrisma.answer.update).toHaveBeenCalledWith({
        where: { id: 'ans-1' },
        data: { deletedAt: expect.any(Date), isBestAnswer: false },
      });
    });

    it('throws NotFoundException when fetching a soft-deleted question thread', async () => {
      mockPrisma.question.findUnique.mockResolvedValue({
        id: 'q-1',
        deletedAt: new Date(),
        answers: [],
      });

      await expect(service.getQuestionThread('q-1')).rejects.toThrow(NotFoundException);
    });
  });
});
