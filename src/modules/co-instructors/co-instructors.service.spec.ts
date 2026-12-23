import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CoInstructorsService, CoInstructorActor } from './co-instructors.service';
import { UserRole } from '@prisma/client';

/**
 * Issue #636 — co-instructor read endpoints.
 *
 * Rows come from the event pipeline; these tests pin the authorization
 * rules (owner / accepted co-instructor / admin only) and the
 * caller-scoped invitation list.
 */
describe('CoInstructorsService (issue #636)', () => {
  let service: CoInstructorsService;

  const ownerAddress = 'G-OWNER';
  const inviteeAddress = 'G-INVITEE';

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    course: { findUnique: jest.fn() },
    coInstructorInvitation: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const course = {
    id: 'COURSE-1',
    title: 'Tailoring 101',
    instructorAddress: ownerAddress,
    instructor: { id: 'instructor-1' },
  };

  const asOwner: CoInstructorActor = {
    id: 'instructor-1',
    stellarAddress: ownerAddress,
    role: UserRole.INSTRUCTOR,
  };
  const asStranger: CoInstructorActor = {
    id: 'user-2',
    stellarAddress: 'G-STRANGER',
    role: UserRole.STUDENT,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CoInstructorsService(mockPrisma as any);
    mockPrisma.course.findUnique.mockResolvedValue(course);
    mockPrisma.coInstructorInvitation.findFirst.mockResolvedValue(null);
    mockPrisma.coInstructorInvitation.findMany.mockResolvedValue([]);
  });

  // -------------------------------------------------------
  // GET /courses/:courseId/co-instructors
  // -------------------------------------------------------

  describe('findCourseCoInstructors', () => {
    const invitation = {
      id: 'inv-1',
      courseId: 'COURSE-1',
      inviteeAddress,
      invitedByAddress: ownerAddress,
      shareBps: 2500,
      status: 'ACCEPTED',
      proposedAt: new Date('2026-12-01T00:00:00Z'),
      acceptedAt: new Date('2026-12-02T00:00:00Z'),
    };

    it('lets the course owner see the list with shares in bps and percent', async () => {
      mockPrisma.coInstructorInvitation.findMany.mockResolvedValue([invitation]);

      const result = await service.findCourseCoInstructors('COURSE-1', asOwner);

      expect(result.data).toEqual([
        expect.objectContaining({
          inviteeAddress,
          shareBps: 2500,
          sharePercent: 25,
          status: 'ACCEPTED',
          courseTitle: 'Tailoring 101',
        }),
      ]);
      expect(result.meta).toEqual({ total: 1 });
    });

    it('lets an accepted co-instructor of the course see the list', async () => {
      mockPrisma.coInstructorInvitation.findFirst.mockResolvedValue({ id: 'inv-1' });
      mockPrisma.coInstructorInvitation.findMany.mockResolvedValue([invitation]);
      const asCoInstructor: CoInstructorActor = {
        id: 'user-9',
        stellarAddress: inviteeAddress,
        role: UserRole.STUDENT,
      };

      const result = await service.findCourseCoInstructors('COURSE-1', asCoInstructor);

      expect(result.data).toHaveLength(1);
    });

    it('lets an admin see the list', async () => {
      mockPrisma.coInstructorInvitation.findMany.mockResolvedValue([invitation]);
      const asAdmin: CoInstructorActor = {
        id: 'admin-1',
        stellarAddress: null,
        role: UserRole.ADMIN,
      };

      const result = await service.findCourseCoInstructors('COURSE-1', asAdmin);
      expect(result.data).toHaveLength(1);
    });

    it('403s for anyone else (shares are revenue information)', async () => {
      await expect(service.findCourseCoInstructors('COURSE-1', asStranger)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockPrisma.coInstructorInvitation.findMany).not.toHaveBeenCalled();
    });

    it('404s for an unknown course', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(null);

      await expect(service.findCourseCoInstructors('COURSE-X', asOwner)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // -------------------------------------------------------
  // GET /co-instructor-invitations
  // -------------------------------------------------------

  describe('findMyPendingInvitations', () => {
    it("lists only the caller's own PENDING invitations, paginated", async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ stellarAddress: inviteeAddress });
      const rows = [
        {
          id: 'inv-1',
          courseId: 'COURSE-1',
          inviteeAddress,
          invitedByAddress: ownerAddress,
          shareBps: 2500,
          status: 'PENDING',
          proposedAt: new Date('2026-12-01T00:00:00Z'),
          acceptedAt: null,
          course: { id: 'COURSE-1', title: 'Tailoring 101' },
        },
      ];
      mockPrisma.$transaction.mockResolvedValue([rows, 1]);
      mockPrisma.coInstructorInvitation.count.mockResolvedValue(1);

      const result = await service.findMyPendingInvitations('user-1', 1, 20);

      // $transaction is invoked with the two Prisma promises; assert on the
      // individual queries they carry.
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.coInstructorInvitation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            inviteeAddress,
            status: 'PENDING',
          },
          skip: 0,
          take: 20,
        }),
      );
      expect(mockPrisma.coInstructorInvitation.count).toHaveBeenCalledWith({
        where: { inviteeAddress, status: 'PENDING' },
      });
      expect(result.data[0]).toEqual(
        expect.objectContaining({
          shareBps: 2500,
          sharePercent: 25,
          status: 'PENDING',
          course: { id: 'COURSE-1', title: 'Tailoring 101' },
        }),
      );
      expect(result.meta).toEqual({ total: 1, page: 1, limit: 20, totalPages: 1 });
    });

    it('returns an empty page when the caller has no wallet linked', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ stellarAddress: null });

      const result = await service.findMyPendingInvitations('user-1');

      expect(result).toEqual({
        data: [],
        meta: { total: 0, page: 1, limit: 20, totalPages: 0 },
      });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });
});
