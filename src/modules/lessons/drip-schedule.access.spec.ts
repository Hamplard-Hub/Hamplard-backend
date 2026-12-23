import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { DripScheduleService } from './drip-schedule.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

// NotificationsService is an unrelated dependency of DripScheduleService and is
// not exercised by these tests; stub it so the suite does not pull in its
// transitive imports.
jest.mock('../notifications/notifications.service', () => ({
  NotificationsService: class NotificationsService {},
}));

describe('DripScheduleService.validateLessonAccess (owner & admin bypass)', () => {
  let service: DripScheduleService;
  let prisma: any;

  const courseOf = (overrides: Record<string, any> = {}) => ({
    id: 'course-1',
    instructorAddress: 'owner-stellar',
    instructor: { id: 'owner-id' },
    ...overrides,
  });

  const lessonOf = (
    courseOverrides: Record<string, any> = {},
    lessonOverrides: Record<string, any> = {},
  ) => ({
    id: 'lesson-1',
    isFree: false,
    module: { courseId: 'course-1', course: courseOf(courseOverrides) },
    ...lessonOverrides,
  });

  beforeEach(async () => {
    prisma = {
      lesson: { findUnique: jest.fn() },
      enrollment: { findUnique: jest.fn() },
      enrollmentLessonUnlock: { findUnique: jest.fn(), upsert: jest.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DripScheduleService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationsService, useValue: { notifyUser: jest.fn() } },
      ],
    }).compile();

    service = module.get<DripScheduleService>(DripScheduleService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('allows the course owner (instructor) to open a non-free lesson without an enrollment, bypassing the drip check', async () => {
    prisma.lesson.findUnique.mockResolvedValue(lessonOf());

    const result = await service.validateLessonAccess(
      { id: 'owner-id', stellarAddress: 'owner-stellar', role: UserRole.INSTRUCTOR },
      'lesson-1',
    );

    expect(result).toEqual({ allowed: true, reason: 'owner' });
    expect(prisma.enrollment.findUnique).not.toHaveBeenCalled();
  });

  it('recognises the course owner when only the stellar address matches', async () => {
    prisma.lesson.findUnique.mockResolvedValue(lessonOf());

    const result = await service.validateLessonAccess(
      { id: 'some-other-id', stellarAddress: 'owner-stellar', role: UserRole.INSTRUCTOR },
      'lesson-1',
    );

    expect(result).toEqual({ allowed: true, reason: 'owner' });
  });

  it('allows an admin to open a non-free lesson on a PENDING course without an enrollment', async () => {
    prisma.lesson.findUnique.mockResolvedValue(
      lessonOf({
        status: 'PENDING',
        instructorAddress: 'someone-else-stellar',
        instructor: { id: 'someone-else-id' },
      }),
    );

    const result = await service.validateLessonAccess(
      { id: 'admin-id', stellarAddress: 'admin-stellar', role: UserRole.ADMIN },
      'lesson-1',
    );

    expect(result).toEqual({ allowed: true, reason: 'admin' });
    expect(prisma.enrollment.findUnique).not.toHaveBeenCalled();
  });

  it('lets an enrolled student open a non-free lesson that is unlocked by the drip schedule', async () => {
    prisma.lesson.findUnique.mockResolvedValue(
      lessonOf({ instructorAddress: 'other-stellar', instructor: { id: 'other-id' } }),
    );
    const unlockAt = new Date(Date.now() - 60_000);
    prisma.enrollment.findUnique.mockResolvedValue({
      id: 'enr-1',
      dripUnlocks: [{ lessonId: 'lesson-1', unlockAt, isOverridden: false }],
    });

    const result = await service.validateLessonAccess(
      { id: 'student-1', role: UserRole.STUDENT },
      'lesson-1',
    );

    expect(result).toEqual({ allowed: true, unlockAt });
  });

  it('blocks an enrolled student when the lesson is still drip-locked', async () => {
    prisma.lesson.findUnique.mockResolvedValue(
      lessonOf({ instructorAddress: 'other-stellar', instructor: { id: 'other-id' } }),
    );
    prisma.enrollment.findUnique.mockResolvedValue({
      id: 'enr-1',
      dripUnlocks: [
        { lessonId: 'lesson-1', unlockAt: new Date(Date.now() + 86_400_000), isOverridden: false },
      ],
    });

    await expect(
      service.validateLessonAccess({ id: 'student-1', role: UserRole.STUDENT }, 'lesson-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('denies a non-enrolled student access to a non-free lesson', async () => {
    prisma.lesson.findUnique.mockResolvedValue(
      lessonOf({ instructorAddress: 'other-stellar', instructor: { id: 'other-id' } }),
    );
    prisma.enrollment.findUnique.mockResolvedValue(null);

    await expect(
      service.validateLessonAccess({ id: 'student-2', role: UserRole.STUDENT }, 'lesson-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.enrollment.findUnique).toHaveBeenCalled();
  });

  it('treats an instructor who does not own the course as a non-enrolled student', async () => {
    prisma.lesson.findUnique.mockResolvedValue(lessonOf());
    prisma.enrollment.findUnique.mockResolvedValue(null);

    await expect(
      service.validateLessonAccess(
        { id: 'other-instructor-id', stellarAddress: 'other-instructor-stellar', role: UserRole.INSTRUCTOR },
        'lesson-1',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('still returns a free-preview grant for free lessons', async () => {
    prisma.lesson.findUnique.mockResolvedValue(lessonOf({}, { isFree: true }));

    const result = await service.validateLessonAccess(
      { id: 'student-3', role: UserRole.STUDENT },
      'lesson-1',
    );

    expect(result).toEqual({ allowed: true, reason: 'free_preview' });
    expect(prisma.enrollment.findUnique).not.toHaveBeenCalled();
  });
});
