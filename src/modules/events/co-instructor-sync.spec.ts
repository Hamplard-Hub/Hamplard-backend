import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CoursesService } from '../courses/courses.service';
import { NotificationType } from '@prisma/client';
import { xdr, Address, Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { EventsService } from './events.service';

/**
 * Issue #636 — co-instructor sync (co_instructors_proposed /
 * co_instructor_accepted).
 *
 * The proposal event replaces the whole pending list (mirroring the
 * contract's set_co_instructors): absent addresses are REVOKED, accepted
 * ones re-pend until re-acceptance, and invitees are notified only on the
 * transition into PENDING.
 */
describe('EventsService — co-instructor sync (issue #636)', () => {
  let service: EventsService;

  const inviterAddress = Keypair.random().publicKey();
  const inviteeAddress = Keypair.random().publicKey();
  const secondAddress = Keypair.random().publicKey();

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    course: { findUnique: jest.fn() },
    coInstructorInvitation: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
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

  const course = {
    id: 'COURSE-1',
    title: 'Tailoring 101',
    instructorAddress: inviterAddress,
  };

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
    mockNotifications.notifyUser.mockResolvedValue(undefined);
    mockPrisma.coInstructorInvitation.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.coInstructorInvitation.create.mockResolvedValue({});
    mockPrisma.coInstructorInvitation.update.mockResolvedValue({});
  });

  // -------------------------------------------------------
  // Payload mapping
  // -------------------------------------------------------

  describe('payload mapping', () => {
    it('maps the proposed tuple (course_id, list, ledger)', () => {
      const list = [{ address: inviteeAddress, share_bps: 2500 }];
      const payload = (service as any).buildEventPayload(
        'co_instructors_proposed',
        ['COURSE-1', list, 12345],
        ['co_instructors_proposed', 'COURSE-1'],
      );
      expect(payload).toEqual({
        courseId: 'COURSE-1',
        coInstructors: list,
        ledgerSeq: 12345,
      });
    });

    it('maps the accepted tuple (co_instructor, course_id, share_bps, ledger)', () => {
      const payload = (service as any).buildEventPayload(
        'co_instructor_accepted',
        [inviteeAddress, 'COURSE-1', 2500, 12346],
        ['co_instructor_accepted', 'COURSE-1'],
      );
      expect(payload).toEqual({
        invitee: inviteeAddress,
        courseId: 'COURSE-1',
        shareBps: 2500,
        ledgerSeq: 12346,
      });
    });
  });

  // -------------------------------------------------------
  // co_instructors_proposed
  // -------------------------------------------------------

  describe('handleCoInstructorsProposed', () => {
    it('revokes absent addresses and creates pending invitations with shares', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course);
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue(null);
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'invitee-user' });

      await (service as any).handleCoInstructorsProposed({
        courseId: 'COURSE-1',
        coInstructors: [{ address: inviteeAddress, share_bps: 2500 }],
      });

      // Everything not in the proposal is revoked (contract replaces the list).
      expect(mockPrisma.coInstructorInvitation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            courseId: 'COURSE-1',
            inviteeAddress: { notIn: [inviteeAddress] },
            status: { not: 'REVOKED' },
          },
          data: { status: 'REVOKED' },
        }),
      );
      expect(mockPrisma.coInstructorInvitation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            courseId: 'COURSE-1',
            inviteeAddress: inviteeAddress,
            invitedByAddress: inviterAddress,
            shareBps: 2500,
            status: 'PENDING',
          }),
        }),
      );
      expect(mockNotifications.notifyUser).toHaveBeenCalledWith(
        'invitee-user',
        NotificationType.CO_INSTRUCTOR_INVITED,
        expect.stringContaining('Tailoring 101'),
        expect.any(String),
        expect.objectContaining({ courseId: 'COURSE-1' }),
      );
    });

    it('re-pends a previously accepted co-instructor and notifies again', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course);
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue({
        id: 'inv-1',
        status: 'ACCEPTED',
      });
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'invitee-user' });

      await (service as any).handleCoInstructorsProposed({
        courseId: 'COURSE-1',
        coInstructors: [{ address: inviteeAddress, share_bps: 3000 }],
      });

      expect(mockPrisma.coInstructorInvitation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inv-1' },
          data: expect.objectContaining({
            status: 'PENDING',
            shareBps: 3000,
            acceptedAt: null,
          }),
        }),
      );
      expect(mockNotifications.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('refreshes the share of an already-pending invitation without re-notifying', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course);
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue({
        id: 'inv-1',
        status: 'PENDING',
      });

      await (service as any).handleCoInstructorsProposed({
        courseId: 'COURSE-1',
        coInstructors: [{ address: inviteeAddress, share_bps: 1500 }],
      });

      expect(mockPrisma.coInstructorInvitation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inv-1' },
          data: { shareBps: 1500 },
        }),
      );
      expect(mockNotifications.notifyUser).not.toHaveBeenCalled();
    });

    it('skips the notification when the invitee has no backend user', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course);
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue(null);
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await (service as any).handleCoInstructorsProposed({
        courseId: 'COURSE-1',
        coInstructors: [{ address: inviteeAddress, share_bps: 2500 }],
      });

      expect(mockPrisma.coInstructorInvitation.create).toHaveBeenCalled();
      expect(mockNotifications.notifyUser).not.toHaveBeenCalled();
    });

    it('throws when the course is not indexed yet (retry until it is)', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(null);

      await expect(
        (service as any).handleCoInstructorsProposed({
          courseId: 'COURSE-1',
          coInstructors: [],
        }),
      ).rejects.toThrow(/not indexed yet/);
    });

    it('throws on a malformed proposal entry', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course);

      await expect(
        (service as any).handleCoInstructorsProposed({
          courseId: 'COURSE-1',
          coInstructors: [{ address: inviteeAddress }],
        }),
      ).rejects.toThrow(/malformed co-instructor entry/);
    });
  });

  // -------------------------------------------------------
  // co_instructor_accepted
  // -------------------------------------------------------

  describe('handleCoInstructorAccepted', () => {
    const payload = {
      invitee: inviteeAddress,
      courseId: 'COURSE-1',
      shareBps: 2500,
    };

    it('creates an ACCEPTED row when no proposal was indexed', async () => {
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue(null);

      await (service as any).handleCoInstructorAccepted(payload);

      expect(mockPrisma.coInstructorInvitation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            courseId: 'COURSE-1',
            inviteeAddress: inviteeAddress,
            shareBps: 2500,
            status: 'ACCEPTED',
          }),
        }),
      );
    });

    it('transitions a PENDING invitation to ACCEPTED', async () => {
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue({
        id: 'inv-1',
        status: 'PENDING',
        shareBps: 2500,
      });

      await (service as any).handleCoInstructorAccepted(payload);

      expect(mockPrisma.coInstructorInvitation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'inv-1' },
          data: expect.objectContaining({
            status: 'ACCEPTED',
            shareBps: 2500,
          }),
        }),
      );
    });

    it('is a no-op when replaying an already-accepted invitation', async () => {
      mockPrisma.coInstructorInvitation.findUnique.mockResolvedValue({
        id: 'inv-1',
        status: 'ACCEPTED',
        shareBps: 2500,
      });

      await (service as any).handleCoInstructorAccepted(payload);

      expect(mockPrisma.coInstructorInvitation.update).not.toHaveBeenCalled();
      expect(mockPrisma.coInstructorInvitation.create).not.toHaveBeenCalled();
    });

    it('throws on a malformed payload', async () => {
      await expect(
        (service as any).handleCoInstructorAccepted({ courseId: 'COURSE-1' }),
      ).rejects.toThrow(/missing required fields/);
    });
  });

  // -------------------------------------------------------
  // processEvent dispatch
  // -------------------------------------------------------

  describe('processEvent dispatch', () => {
    it('persists the merged payload and dispatches co_instructor_accepted', async () => {
      const rows: any[] = [];
      mockPrisma.chainEvent.create.mockImplementation(({ data }: any) => {
        rows.push(data);
        return Promise.resolve({ id: `row-${rows.length}` });
      });
      const handler = jest
        .spyOn(service as any, 'handleCoInstructorAccepted')
        .mockResolvedValue(undefined);

      await (service as any).processEvent({
        ledger: 700,
        txHash: 'tx-3',
        topic: [xdr.ScVal.scvSymbol('co_instructor_accepted'), xdr.ScVal.scvString('COURSE-1')],
        value: xdr.ScVal.scvVec([
          new Address(inviteeAddress).toScVal(),
          xdr.ScVal.scvString('COURSE-1'),
          nativeToScVal(2500, { type: 'u32' }),
          nativeToScVal(12346, { type: 'u64' }),
        ]),
      });

      expect(handler).toHaveBeenCalledWith({
        invitee: inviteeAddress,
        courseId: 'COURSE-1',
        shareBps: 2500,
        ledgerSeq: '12346',
      });
      expect(rows[0].courseId).toBe('COURSE-1');
    });
  });
});
