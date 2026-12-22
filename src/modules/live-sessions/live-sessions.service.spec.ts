import { Test, TestingModule } from '@nestjs/testing';
import { LiveSessionsService } from './live-sessions.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EnrollmentStatus, LiveSessionStatus, UserRole } from '@prisma/client';

describe('LiveSessionsService', () => {
  let service: LiveSessionsService;
  let prisma: any;

  const mockPrisma = {
    course: { findUnique: jest.fn() },
    liveSession: {
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    enrollment: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    liveSessionRsvp: {
      create: jest.fn(),
      delete: jest.fn(),
      findUnique: jest.fn(),
      count: jest.fn(),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LiveSessionsService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<LiveSessionsService>(LiveSessionsService);
    prisma = module.get(PrismaService);
    jest.clearAllMocks();
  });

  it('should schedule a session when instructor is available', async () => {
    const user = { id: 'inst-1', stellarAddress: 'G_INST_1' };
    mockPrisma.course.findUnique.mockResolvedValue({
      id: 'course-1',
      instructorAddress: 'G_INST_1',
      instructor: { id: 'inst-1' },
    });
    mockPrisma.liveSession.findMany.mockResolvedValue([]);
    mockPrisma.liveSession.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'sess-1', ...data }),
    );

    const result = await service.scheduleSession(user, {
      courseId: 'course-1',
      title: 'Live Workshop',
      scheduledAt: new Date(Date.now() + 86400000).toISOString(),
    });

    expect(result.id).toBe('sess-1');
    expect(result.status).toBe(LiveSessionStatus.SCHEDULED);
  });

  it('should throw ConflictException if instructor has an overlapping session', async () => {
    const user = { id: 'inst-1', stellarAddress: 'G_INST_1' };
    const startTime = new Date(Date.now() + 86400000);

    mockPrisma.course.findUnique.mockResolvedValue({
      id: 'course-1',
      instructorAddress: 'G_INST_1',
      instructor: { id: 'inst-1' },
    });
    mockPrisma.liveSession.findMany.mockResolvedValue([
      {
        id: 'sess-existing',
        title: 'Existing Session',
        scheduledAt: startTime,
        durationMinutes: 60,
        status: LiveSessionStatus.SCHEDULED,
      },
    ]);

    await expect(
      service.scheduleSession(user, {
        courseId: 'course-1',
        title: 'Conflicting Session',
        scheduledAt: startTime.toISOString(),
        durationMinutes: 60,
      }),
    ).rejects.toThrow(ConflictException);
  });

  describe('updateSession ownership check', () => {
    it('should throw ForbiddenException if user is neither course instructor id nor instructorAddress', async () => {
      mockPrisma.liveSession.findUnique.mockResolvedValue({
        id: 'sess-1',
        instructorAddress: 'G_INST_1',
        course: {
          instructorAddress: 'G_INST_1',
          instructor: { id: 'inst-1' },
        },
      });

      const unauthorizedUser = { id: 'other-user', stellarAddress: 'G_OTHER' };

      await expect(
        service.updateSession(unauthorizedUser, 'sess-1', { title: 'New Title' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should allow update if user id matches course instructor id', async () => {
      const instructorUser = { id: 'inst-1', stellarAddress: 'G_OTHER' };
      mockPrisma.liveSession.findUnique.mockResolvedValue({
        id: 'sess-1',
        title: 'Old Title',
        scheduledAt: new Date(),
        durationMinutes: 60,
        capacity: 50,
        status: LiveSessionStatus.SCHEDULED,
        course: {
          instructorAddress: 'G_INST_1',
          instructor: { id: 'inst-1' },
        },
      });
      mockPrisma.liveSession.update.mockResolvedValue({ id: 'sess-1', title: 'New Title' });

      const res = await service.updateSession(instructorUser, 'sess-1', { title: 'New Title' });
      expect(res.title).toBe('New Title');
    });
  });

  describe('rsvpToSession and cancelRsvp', () => {
    it('should throw ForbiddenException if student is not enrolled', async () => {
      mockPrisma.liveSession.findUnique.mockResolvedValue({
        id: 'sess-1',
        courseId: 'course-1',
        capacity: 10,
      });
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);

      await expect(
        service.rsvpToSession({ id: 'student-1' }, 'sess-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw ConflictException if session is at capacity', async () => {
      mockPrisma.liveSession.findUnique.mockResolvedValue({
        id: 'sess-1',
        courseId: 'course-1',
        capacity: 2,
      });
      mockPrisma.enrollment.findUnique.mockResolvedValue({ id: 'enr-1' });
      mockPrisma.liveSessionRsvp.count.mockResolvedValue(2);

      await expect(
        service.rsvpToSession({ id: 'student-1' }, 'sess-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('should successfully create RSVP when enrolled and under capacity', async () => {
      mockPrisma.liveSession.findUnique.mockResolvedValue({
        id: 'sess-1',
        courseId: 'course-1',
        capacity: 5,
      });
      mockPrisma.enrollment.findUnique.mockResolvedValue({ id: 'enr-1' });
      mockPrisma.liveSessionRsvp.count.mockResolvedValue(1);
      mockPrisma.liveSessionRsvp.create.mockResolvedValue({
        id: 'rsvp-1',
        sessionId: 'sess-1',
        studentId: 'student-1',
      });

      const res = await service.rsvpToSession({ id: 'student-1' }, 'sess-1');
      expect(res.id).toBe('rsvp-1');
    });

    it('should not overbook when 10 RSVPs race for the last seat', async () => {
      const capacity = 1;
      const rsvps: Array<{ id: string; sessionId: string; studentId: string }> = [];
      let lock: Promise<void> = Promise.resolve();

      // Serialize access to the session row, mimicking a row lock / serializable tx.
      const withRowLock = async <T>(fn: () => Promise<T>): Promise<T> => {
        const previous = lock;
        let release!: () => void;
        lock = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          return await fn();
        } finally {
          release();
        }
      };

      const txClient = {
        liveSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'sess-1',
            courseId: 'course-1',
            capacity,
          }),
        },
        enrollment: {
          findUnique: jest.fn().mockResolvedValue({ id: 'enr-1' }),
        },
        liveSessionRsvp: {
          count: jest.fn(async ({ where }: any) => {
            await Promise.resolve();
            return rsvps.filter((r) => r.sessionId === where.sessionId).length;
          }),
          create: jest.fn(async ({ data }: any) => {
            await Promise.resolve();
            const rsvp = { id: `rsvp-${rsvps.length + 1}`, ...data };
            rsvps.push(rsvp);
            return rsvp;
          }),
        },
      };

      mockPrisma.$transaction = jest.fn(async (arg: any) => {
        if (typeof arg === 'function') {
          return withRowLock(() => arg(txClient));
        }
        return arg;
      });

      const students = Array.from({ length: 10 }, (_, i) => ({ id: `student-${i + 1}` }));

      const results = await Promise.allSettled(
        students.map((student) => service.rsvpToSession(student, 'sess-1')),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(9);
      rejected.forEach((r) => expect(r.reason).toBeInstanceOf(ConflictException));
      expect(rsvps).toHaveLength(1);
      expect(await txClient.liveSessionRsvp.count({ where: { sessionId: 'sess-1' } })).toBe(1);
    });

    describe('read access to session meeting links', () => {
      const sessionRecord = (overrides: Record<string, any> = {}) => ({
        id: 'session-1',
        courseId: 'course-1',
        instructorAddress: 'G_INSTRUCTOR',
        title: 'Live Workshop',
        meetingUrl: 'https://meet.example/session-1',
        course: {
          id: 'course-1',
          title: 'Course title',
          thumbnailUrl: 'https://cdn.example/course.png',
          price: 99,
          instructor: { id: 'instructor-1' },
        },
        ...overrides,
      });

      it('does not return the meeting URL to anonymous callers and only returns a course summary', async () => {
        mockPrisma.liveSession.findUnique.mockResolvedValue(sessionRecord());

        const result = await service.getSessionById('session-1');

        expect(result).not.toHaveProperty('meetingUrl');
        expect(result.course).toEqual({
          id: 'course-1',
          title: 'Course title',
          thumbnailUrl: 'https://cdn.example/course.png',
        });
        expect(result.course).not.toHaveProperty('price');
        expect(mockPrisma.enrollment.findMany).not.toHaveBeenCalled();
      });

      it('does not return the meeting URL to an authenticated non-enrolled caller', async () => {
        mockPrisma.liveSession.findUnique.mockResolvedValue(sessionRecord());
        mockPrisma.enrollment.findMany.mockResolvedValue([]);

        const result = await service.getSessionById('session-1', {
          id: 'student-1',
          role: UserRole.STUDENT,
        });

        expect(result).not.toHaveProperty('meetingUrl');
        expect(mockPrisma.enrollment.findMany).toHaveBeenCalledWith({
          where: {
            studentId: 'student-1',
            courseId: { in: ['course-1'] },
            status: { not: EnrollmentStatus.REFUNDED },
          },
          select: { courseId: true },
          take: 1,
        });
      });

      it('returns the meeting URL to an enrolled caller', async () => {
        mockPrisma.liveSession.findUnique.mockResolvedValue(sessionRecord());
        mockPrisma.enrollment.findMany.mockResolvedValue([{ courseId: 'course-1' }]);

        const result = await service.getSessionById('session-1', {
          id: 'student-1',
          role: UserRole.STUDENT,
        });

        expect(result.meetingUrl).toBe('https://meet.example/session-1');
      });

      it.each([
        ['instructor', { id: 'instructor-1', role: UserRole.INSTRUCTOR }],
        ['admin', { id: 'admin-1', role: UserRole.ADMIN }],
      ])('returns the meeting URL to an authorized %s', async (_label, user) => {
        mockPrisma.liveSession.findUnique.mockResolvedValue(sessionRecord());

        const result = await service.getSessionById('session-1', user);

        expect(result.meetingUrl).toBe('https://meet.example/session-1');
        expect(mockPrisma.enrollment.findMany).not.toHaveBeenCalled();
      });

      it('does not grant access for a refunded enrollment', async () => {
        mockPrisma.liveSession.findUnique.mockResolvedValue(sessionRecord());
        mockPrisma.enrollment.findMany.mockResolvedValue([]);

        const result = await service.getSessionById('session-1', {
          id: 'student-1',
          role: UserRole.STUDENT,
        });

        expect(result).not.toHaveProperty('meetingUrl');
      });

      it('applies the same privacy and course projection to upcoming sessions (paginated)', async () => {
        mockPrisma.liveSession.findMany.mockResolvedValue([sessionRecord()]);
        mockPrisma.liveSession.count.mockResolvedValue(1);

        const result = await service.getUpcomingSessions(undefined, undefined, undefined, 2, 5);

        expect(result.meta).toEqual({ total: 1, page: 2, limit: 5, totalPages: 1 });
        expect(result.data[0]).not.toHaveProperty('meetingUrl');
        expect(result.data[0].course).toEqual({
          id: 'course-1',
          title: 'Course title',
          thumbnailUrl: 'https://cdn.example/course.png',
        });
      });
    });

    it('should cancel RSVP successfully', async () => {
      mockPrisma.liveSession.findUnique.mockResolvedValue({ id: 'sess-1' });
      mockPrisma.liveSessionRsvp.findUnique.mockResolvedValue({ id: 'rsvp-1' });
      mockPrisma.liveSessionRsvp.delete.mockResolvedValue({ id: 'rsvp-1' });

      const res = await service.cancelRsvp({ id: 'student-1' }, 'sess-1');
      expect(res.id).toBe('rsvp-1');
    });
  });
});
