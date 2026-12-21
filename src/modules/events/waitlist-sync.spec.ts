import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CoursesService } from '../courses/courses.service';
import { NotificationType } from '@prisma/client';
import { xdr, Address, Keypair } from '@stellar/stellar-sdk';
import { EventsService } from './events.service';

/**
 * Issue #635 — waitlist sync (waitlist_joined / waitlist_left /
 * waitlist_ready) plus the waitlist half of student_enrolled.
 *
 * Key invariants under replay:
 *  - joined: upsert on (courseId, studentId), rejoin resets to WAITING
 *  - left:   guarded update, already-left rows are untouched
 *  - ready:  only the WAITING → READY transition notifies → no double notify
 *  - enrolled: waitlist rows retire to ENROLLED, capacity cache refreshed
 */
describe('EventsService — waitlist sync (issue #635)', () => {
  let service: EventsService;

  const studentAddress = Keypair.random().publicKey();

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    enrollment: { findUnique: jest.fn() },
    course: { findUnique: jest.fn() },
    waitlistEntry: {
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    chainEvent: { create: jest.fn(), update: jest.fn() },
  };
  const mockStellar = {};
  const mockNotifications = { notifyUser: jest.fn() };
  const mockCourses = { invalidateCourseCapacity: jest.fn() };

  const buildScheduler = () => ({
    doesExist: jest.fn(() => false),
    addInterval: jest.fn(),
    deleteInterval: jest.fn(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new EventsService(
      mockPrisma as unknown as PrismaService,
      mockStellar as unknown as StellarService,
      mockNotifications as unknown as NotificationsService,
      mockCourses as unknown as CoursesService,
      { get: jest.fn() } as any,
      buildScheduler() as any,
    );
    mockPrisma.chainEvent.create.mockResolvedValue({ id: 'event-1' });
    mockPrisma.chainEvent.update.mockResolvedValue({});
    mockPrisma.waitlistEntry.updateMany.mockResolvedValue({ count: 1 });
    mockCourses.invalidateCourseCapacity.mockResolvedValue(undefined);
    mockNotifications.notifyUser.mockResolvedValue(undefined);
  });

  // -------------------------------------------------------
  // Payload mapping
  // -------------------------------------------------------

  it('maps (student, course_id) tuples for all three waitlist events', () => {
    for (const name of ['waitlist_joined', 'waitlist_left', 'waitlist_ready']) {
      const payload = (service as any).buildEventPayload(
        name,
        [studentAddress, 'COURSE-1'],
        [name, 'COURSE-1'],
      );
      expect(payload).toEqual({ student: studentAddress, courseId: 'COURSE-1' });
    }
  });

  // -------------------------------------------------------
  // waitlist_joined
  // -------------------------------------------------------

  describe('handleWaitlistJoined', () => {
    const payload = { student: studentAddress, courseId: 'COURSE-1' };

    it('upserts a WAITING entry for the mapped user', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.waitlistEntry.upsert.mockResolvedValue({});

      await (service as any).handleWaitlistJoined(payload);

      expect(mockPrisma.waitlistEntry.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            courseId_studentId: { courseId: 'COURSE-1', studentId: 'user-1' },
          },
          create: expect.objectContaining({
            courseId: 'COURSE-1',
            studentId: 'user-1',
            status: 'WAITING',
          }),
          // Replay: back to WAITING at the back of the queue (contract push_back).
          update: expect.objectContaining({ status: 'WAITING' }),
        }),
      );
    });

    it('throws for an unmapped address so the event is retried, not dropped', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect((service as any).handleWaitlistJoined(payload)).rejects.toThrow(
        /no backend user/,
      );
    });

    it('throws on a malformed payload', async () => {
      await expect(
        (service as any).handleWaitlistJoined({ student: studentAddress }),
      ).rejects.toThrow(/missing required fields/);
    });
  });

  // -------------------------------------------------------
  // waitlist_left
  // -------------------------------------------------------

  describe('handleWaitlistLeft', () => {
    it('marks only active entries LEFT (guarded update)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });

      await (service as any).handleWaitlistLeft({
        student: studentAddress,
        courseId: 'COURSE-1',
      });

      expect(mockPrisma.waitlistEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            courseId: 'COURSE-1',
            studentId: 'user-1',
            status: { in: ['WAITING', 'READY'] },
          },
          data: { status: 'LEFT' },
        }),
      );
    });

    it('is a quiet no-op for an address that never joined through the backend', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await (service as any).handleWaitlistLeft({
        student: studentAddress,
        courseId: 'COURSE-1',
      });

      expect(mockPrisma.waitlistEntry.updateMany).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------
  // waitlist_ready
  // -------------------------------------------------------

  describe('handleWaitlistReady', () => {
    const payload = { student: studentAddress, courseId: 'COURSE-1' };

    it('notifies exactly once on the WAITING → READY transition', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.waitlistEntry.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.course.findUnique.mockResolvedValue({ title: 'Tailoring 101' });

      await (service as any).handleWaitlistReady(payload);

      expect(mockPrisma.waitlistEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            courseId: 'COURSE-1',
            studentId: 'user-1',
            status: 'WAITING',
          },
          data: expect.objectContaining({ status: 'READY' }),
        }),
      );
      expect(mockNotifications.notifyUser).toHaveBeenCalledWith(
        'user-1',
        NotificationType.WAITLIST_READY,
        expect.stringContaining('Tailoring 101'),
        expect.any(String),
        expect.objectContaining({ courseId: 'COURSE-1', status: 'READY' }),
      );
    });

    it('does NOT notify when the transition was already applied (replay)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.waitlistEntry.updateMany.mockResolvedValue({ count: 0 });

      await (service as any).handleWaitlistReady(payload);

      expect(mockNotifications.notifyUser).not.toHaveBeenCalled();
    });

    it('does NOT notify when the student has no backend user (warn only)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await (service as any).handleWaitlistReady(payload);

      expect(mockPrisma.waitlistEntry.updateMany).not.toHaveBeenCalled();
      expect(mockNotifications.notifyUser).not.toHaveBeenCalled();
    });

    it('still notifies with a generic title when the course row is missing', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.waitlistEntry.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.course.findUnique.mockResolvedValue(null);

      await (service as any).handleWaitlistReady(payload);

      expect(mockNotifications.notifyUser).toHaveBeenCalledWith(
        'user-1',
        NotificationType.WAITLIST_READY,
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ courseId: 'COURSE-1' }),
      );
    });
  });

  // -------------------------------------------------------
  // student_enrolled — waitlist retirement + capacity refresh
  // -------------------------------------------------------

  describe('handleStudentEnrolled side effects', () => {
    it('retires the waitlist entry and invalidates the capacity cache', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.enrollment.findUnique.mockResolvedValue({ id: 'enr-1' });

      await (service as any).handleStudentEnrolled(['COURSE-1', studentAddress, '5000000']);

      expect(mockPrisma.waitlistEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            courseId: 'COURSE-1',
            studentId: 'user-1',
            status: { in: ['WAITING', 'READY'] },
          },
          data: { status: 'ENROLLED' },
        }),
      );
      expect(mockCourses.invalidateCourseCapacity).toHaveBeenCalledWith('COURSE-1');
    });

    it('skips the waitlist update for an unmapped student but still refreshes capacity', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await (service as any).handleStudentEnrolled(['COURSE-1', studentAddress, '5000000']);

      expect(mockPrisma.waitlistEntry.updateMany).not.toHaveBeenCalled();
      expect(mockCourses.invalidateCourseCapacity).toHaveBeenCalledWith('COURSE-1');
    });
  });

  // -------------------------------------------------------
  // processEvent dispatch (topics included)
  // -------------------------------------------------------

  describe('processEvent dispatch', () => {
    it('persists the merged payload and dispatches waitlist_ready', async () => {
      const rows: any[] = [];
      mockPrisma.chainEvent.create.mockImplementation(({ data }: any) => {
        rows.push(data);
        return Promise.resolve({ id: `row-${rows.length}` });
      });
      const handler = jest
        .spyOn(service as any, 'handleWaitlistReady')
        .mockResolvedValue(undefined);

      await (service as any).processEvent({
        ledger: 600,
        txHash: 'tx-2',
        topic: [xdr.ScVal.scvSymbol('waitlist_ready'), xdr.ScVal.scvString('COURSE-1')],
        value: xdr.ScVal.scvVec([
          new Address(studentAddress).toScVal(),
          xdr.ScVal.scvString('COURSE-1'),
        ]),
      });

      expect(handler).toHaveBeenCalledWith({
        student: studentAddress,
        courseId: 'COURSE-1',
      });
      expect(rows[0].courseId).toBe('COURSE-1');
      expect(mockPrisma.chainEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ processed: true }),
        }),
      );
    });
  });
});
