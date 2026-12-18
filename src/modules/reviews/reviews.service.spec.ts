import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ReviewsService } from './reviews.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('ReviewsService (Issue #173) — edit/delete/admin', () => {
  let service: ReviewsService;

  const existingReview = {
    id: 'rev1',
    courseId: 'course1',
    studentId: 'student1',
    rating: 4,
    comment: 'Good course',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockPrisma = {
    course: { findUnique: jest.fn().mockResolvedValue({ id: 'course1' }), update: jest.fn() },
    courseReview: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn().mockResolvedValue({ _avg: { rating: 4 }, _count: { _all: 1 } }),
    },
    $transaction: jest.fn(),
  };

  const mockEnrollments = { isEnrolled: jest.fn().mockResolvedValue(true) };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReviewsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EnrollmentsService, useValue: mockEnrollments },
      ],
    }).compile();

    service = module.get<ReviewsService>(ReviewsService);
    jest.clearAllMocks();
  });

  it('should update own review', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(existingReview);
    mockPrisma.courseReview.update.mockResolvedValue({ ...existingReview, rating: 5 });

    const result = await service.updateMyReview('student1', 'course1', { rating: 5 });
    expect(result.rating).toBe(5);
  });

  it('should reject update from non-owner (403)', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(existingReview);

    await expect(
      service.updateMyReview('other-student', 'course1', { rating: 3 }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('should delete own review', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(existingReview);
    mockPrisma.courseReview.delete.mockResolvedValue(existingReview);

    const result = await service.deleteMyReview('student1', 'course1');
    expect(result.message).toBe('Review deleted');
  });

  it('should reject delete from non-owner (403)', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(existingReview);

    await expect(
      service.deleteMyReview('other-student', 'course1'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('should 404 on delete if review not found', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(null);

    await expect(
      service.deleteMyReview('student1', 'course1'),
    ).rejects.toThrow(NotFoundException);
  });

  it('admin should delete any review by id', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(existingReview);
    mockPrisma.courseReview.delete.mockResolvedValue(existingReview);

    const result = await service.adminDeleteReview('rev1');
    expect(result.message).toBe('Review deleted by admin');
  });

  it('admin delete should 404 if review not found', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(null);

    await expect(service.adminDeleteReview('nonexistent')).rejects.toThrow(NotFoundException);
  });
});

describe('ReviewsService (Issue #485) — instructor replies', () => {
  let service: ReviewsService;

  const mockPrisma: any = {
    course: { findUnique: jest.fn(), update: jest.fn() },
    courseReview: {
      findUnique: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    $transaction: jest.fn((ops: any[]) => Promise.all(ops)),
  };

  const mockEnrollments: any = { isEnrolled: jest.fn() };
  const mockNotifications: any = { notifyUser: jest.fn().mockResolvedValue({}) };

  const reviewWithCourse = {
    id: 'rev1',
    courseId: 'course1',
    studentId: 'student1',
    rating: 5,
    comment: 'Loved it!',
    instructorReply: null,
    repliedAt: null,
    replyUpdatedAt: null,
    course: {
      id: 'course1',
      title: 'Pattern Drafting 101',
      instructorAddress: 'GINSTRUCTOR',
      instructor: { id: 'inst1' },
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReviewsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EnrollmentsService, useValue: mockEnrollments },
        { provide: NotificationsService, useValue: mockNotifications },
      ],
    }).compile();

    service = module.get<ReviewsService>(ReviewsService);
    jest.clearAllMocks();
  });

  it('allows the course owner to add a reply and notifies the student', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(reviewWithCourse);
    mockPrisma.courseReview.update.mockImplementation(async ({ data }: any) => ({
      ...reviewWithCourse,
      ...data,
      student: { id: 'student1', name: 'Ada', avatarUrl: null },
    }));

    const result = await service.addReply(
      'course1',
      'rev1',
      { id: 'inst1', stellarAddress: 'GINSTRUCTOR' },
      { reply: 'Thank you so much!' },
    );

    expect(result.instructorReply).toBe('Thank you so much!');
    expect(result.repliedAt).toBeInstanceOf(Date);
    expect(mockNotifications.notifyUser).toHaveBeenCalledWith(
      'student1',
      'REVIEW_REPLY',
      'Instructor replied to your review',
      'The instructor of "Pattern Drafting 101" replied to your review.',
      { courseId: 'course1', reviewId: 'rev1' },
    );
  });

  it('rejects adding a second reply with ConflictException', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue({
      ...reviewWithCourse,
      instructorReply: 'Already replied',
    });

    await expect(
      service.addReply('course1', 'rev1', { id: 'inst1' }, { reply: 'Another reply' }),
    ).rejects.toThrow('A reply already exists for this review');
    expect(mockPrisma.courseReview.update).not.toHaveBeenCalled();
  });

  it('allows the course owner to edit an existing reply', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue({
      ...reviewWithCourse,
      instructorReply: 'Initial reply',
      repliedAt: new Date('2026-01-01T00:00:00Z'),
    });
    mockPrisma.courseReview.update.mockImplementation(async ({ data }: any) => ({
      ...reviewWithCourse,
      instructorReply: data.instructorReply,
      replyUpdatedAt: data.replyUpdatedAt,
    }));

    const result = await service.updateReply(
      'course1',
      'rev1',
      { id: 'inst1' },
      { reply: 'Updated reply' },
    );

    expect(result.instructorReply).toBe('Updated reply');
    expect(result.replyUpdatedAt).toBeInstanceOf(Date);
  });

  it('rejects non-owners with ForbiddenException', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(reviewWithCourse);

    await expect(
      service.addReply('course1', 'rev1', { id: 'other-user' }, { reply: 'Unauthorized' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.updateReply('course1', 'rev1', { id: 'other-user' }, { reply: 'Unauthorized' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('throws NotFoundException when review belongs to a different course or does not exist', async () => {
    mockPrisma.courseReview.findUnique.mockResolvedValue(reviewWithCourse);

    await expect(
      service.addReply('other-course', 'rev1', { id: 'inst1' }, { reply: 'Hello' }),
    ).rejects.toThrow(NotFoundException);

    mockPrisma.courseReview.findUnique.mockResolvedValue(null);
    await expect(
      service.updateReply('course1', 'missing', { id: 'inst1' }, { reply: 'Hello' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('returns instructorReply in findForCourse results', async () => {
    const repliedReview = {
      ...reviewWithCourse,
      instructorReply: 'Thanks!',
      repliedAt: new Date(),
      replyUpdatedAt: new Date(),
      student: { id: 'student1', name: 'Ada', avatarUrl: null },
    };
    mockPrisma.courseReview.findMany.mockResolvedValue([repliedReview]);
    mockPrisma.courseReview.count.mockResolvedValue(1);

    const res = await service.findForCourse('course1', 1, 20);
    expect(res.data[0].instructorReply).toBe('Thanks!');
  });
});
