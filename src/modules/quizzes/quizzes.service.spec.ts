import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { QuizzesService } from './quizzes.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { UpdateQuizPolicyDto } from './dto/update-quiz-policy.dto';
import { UserRole } from '@prisma/client';

describe('QuizzesService (Issue #168) — hide correctAnswer from students', () => {
  let service: QuizzesService;

  const mockQuestion = {
    id: 'q1',
    lessonId: 'l1',
    question: 'What is 2+2?',
    type: 'SINGLE_CHOICE',
    options: ['3', '4', '5'],
    correctAnswer: [1],
    explanation: 'Basic arithmetic',
    points: 1,
    position: 1,
  };

  const mockPrisma = {
    lesson: {
      findUnique: jest.fn().mockResolvedValue({ id: 'l1' }),
      update: jest.fn(),
    },
    quizQuestion: {
      findUnique: jest.fn().mockResolvedValue(mockQuestion),
      findMany: jest.fn().mockResolvedValue([mockQuestion]),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QuizzesService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<QuizzesService>(QuizzesService);
    jest.clearAllMocks();
    mockPrisma.lesson.findUnique.mockResolvedValue({ id: 'l1' });
    mockPrisma.quizQuestion.findUnique.mockResolvedValue(mockQuestion);
    mockPrisma.quizQuestion.findMany.mockResolvedValue([mockQuestion]);
  });

  it('should hide correctAnswer and explanation for STUDENT on getQuestionById', async () => {
    const result = await service.getQuestionById('q1', UserRole.STUDENT);
    expect(result).not.toHaveProperty('correctAnswer');
    expect(result).not.toHaveProperty('explanation');
    expect(result).toHaveProperty('question');
  });

  it('should include correctAnswer and explanation for INSTRUCTOR on getQuestionById', async () => {
    const result = await service.getQuestionById('q1', UserRole.INSTRUCTOR);
    expect(result).toHaveProperty('correctAnswer');
    expect(result).toHaveProperty('explanation');
  });

  it('should hide correctAnswer and explanation for STUDENT on getQuestionsByLesson', async () => {
    const results = await service.getQuestionsByLesson('l1', UserRole.STUDENT);
    expect(results.length).toBeGreaterThan(0);
    for (const q of results) {
      expect(q).not.toHaveProperty('correctAnswer');
      expect(q).not.toHaveProperty('explanation');
    }
  });

  it('should include correctAnswer for INSTRUCTOR on getQuestionsByLesson', async () => {
    const results = await service.getQuestionsByLesson('l1', UserRole.INSTRUCTOR);
    expect(results[0]).toHaveProperty('correctAnswer');
  });

  describe('updateQuizPolicy (Issue #486)', () => {
    const ownedLesson = {
      id: 'l1',
      module: {
        course: {
          instructorAddress: 'GINSTR',
          instructor: { id: 'inst-1' },
        },
      },
    };

    it('updates quiz policy for course owner', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(ownedLesson);
      mockPrisma.lesson.update.mockResolvedValue({
        id: 'l1',
        passThreshold: 80,
        maxAttempts: 3,
        attemptCooldownMinutes: 15,
      });

      const result = await service.updateQuizPolicy(
        'l1',
        { passThreshold: 80, maxAttempts: 3, attemptCooldownMinutes: 15 },
        'inst-1',
        UserRole.INSTRUCTOR,
      );

      expect(mockPrisma.lesson.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'l1' },
          data: {
            passThreshold: 80,
            maxAttempts: 3,
            attemptCooldownMinutes: 15,
          },
        }),
      );
      expect(result.passThreshold).toBe(80);
    });

    it('allows clearing maxAttempts to null and allows admin access', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(ownedLesson);
      mockPrisma.lesson.update.mockResolvedValue({
        id: 'l1',
        passThreshold: 70,
        maxAttempts: null,
        attemptCooldownMinutes: 0,
      });

      const result = await service.updateQuizPolicy(
        'l1',
        { maxAttempts: null },
        'admin-1',
        UserRole.ADMIN,
      );

      expect(mockPrisma.lesson.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { maxAttempts: null },
        }),
      );
      expect(result.maxAttempts).toBeNull();
    });

    it('rejects non-owner instructors with ForbiddenException', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(ownedLesson);

      await expect(
        service.updateQuizPolicy('l1', { passThreshold: 60 }, 'other-inst', UserRole.INSTRUCTOR),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.lesson.update).not.toHaveBeenCalled();
    });

    it('throws NotFoundException if lesson does not exist', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(null);

      await expect(
        service.updateQuizPolicy('missing', { passThreshold: 60 }, 'inst-1', UserRole.INSTRUCTOR),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when no policy fields are provided', async () => {
      mockPrisma.lesson.findUnique.mockResolvedValue(ownedLesson);

      await expect(
        service.updateQuizPolicy('l1', {}, 'inst-1', UserRole.INSTRUCTOR),
      ).rejects.toThrow(BadRequestException);
    });

    it('validates UpdateQuizPolicyDto constraints', async () => {
      expect(
        await validate(
          plainToInstance(UpdateQuizPolicyDto, {
            passThreshold: 0,
            maxAttempts: null,
            attemptCooldownMinutes: 0,
          }),
        ),
      ).toHaveLength(0);

      expect(
        await validate(plainToInstance(UpdateQuizPolicyDto, { passThreshold: 101 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(UpdateQuizPolicyDto, { passThreshold: -1 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(UpdateQuizPolicyDto, { maxAttempts: 0 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(UpdateQuizPolicyDto, { attemptCooldownMinutes: -1 })),
      ).not.toHaveLength(0);
    });
  });
});
