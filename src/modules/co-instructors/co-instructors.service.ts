import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CoInstructorStatus, UserRole } from '@prisma/client';

/** Authenticated caller as attached to the request by JwtStrategy. */
export interface CoInstructorActor {
  id: string;
  stellarAddress?: string | null;
  role: UserRole;
}

/**
 * Co-instructor read API (issue #636).
 *
 * Rows are written exclusively by the chain event handlers in EventsService
 * (co_instructors_proposed / co_instructor_accepted); this service exposes
 * the contract-derived state with authorization checks.
 */
@Injectable()
export class CoInstructorsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A course's co-instructor list with shares (basis points, the contract's
   * unit) and on-chain acceptance status.
   *
   * Restricted to the course's instructor, an accepted co-instructor of the
   * course, or an admin — shares are revenue information.
   */
  async findCourseCoInstructors(courseId: string, viewer: CoInstructorActor) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      select: {
        id: true,
        title: true,
        instructorAddress: true,
        instructor: { select: { id: true } },
      },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);

    const isAdmin = viewer.role === UserRole.ADMIN;
    const isOwner =
      viewer.id === course.instructor.id ||
      (!!viewer.stellarAddress && viewer.stellarAddress === course.instructorAddress);
    const isCoInstructor =
      !!viewer.stellarAddress &&
      (await this.prisma.coInstructorInvitation.findFirst({
        where: {
          courseId,
          inviteeAddress: viewer.stellarAddress,
          status: CoInstructorStatus.ACCEPTED,
        },
        select: { id: true },
      }));

    if (!isAdmin && !isOwner && !isCoInstructor) {
      throw new ForbiddenException("You do not have access to this course's co-instructor list");
    }

    const invitations = await this.prisma.coInstructorInvitation.findMany({
      where: { courseId },
      orderBy: [{ proposedAt: 'asc' }, { id: 'asc' }],
    });

    return {
      data: invitations.map((inv) => this.toDto(inv, course.title)),
      meta: { total: invitations.length },
    };
  }

  /**
   * The caller's own pending invitations. The address comes from the
   * authenticated user — a caller can never list someone else's invitations.
   */
  async findMyPendingInvitations(userId: string, page = 1, limit = 20) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { stellarAddress: true },
    });
    if (!user?.stellarAddress) {
      // No linked wallet address can match any on-chain invitation.
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    const where = {
      inviteeAddress: user.stellarAddress,
      status: CoInstructorStatus.PENDING,
    };
    const [invitations, total] = await this.prisma.$transaction([
      this.prisma.coInstructorInvitation.findMany({
        where,
        include: { course: { select: { id: true, title: true } } },
        orderBy: [{ proposedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.coInstructorInvitation.count({ where }),
    ]);

    return {
      data: invitations.map((inv) => ({
        ...this.toDto(inv, inv.course?.title),
        course: inv.course,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Share is stored in the contract's basis points; expose both forms. */
  private toDto(
    inv: {
      id: string;
      courseId: string;
      inviteeAddress: string;
      invitedByAddress: string | null;
      shareBps: number;
      status: CoInstructorStatus;
      proposedAt: Date;
      acceptedAt: Date | null;
    },
    courseTitle?: string,
  ) {
    return {
      id: inv.id,
      courseId: inv.courseId,
      courseTitle: courseTitle ?? null,
      inviteeAddress: inv.inviteeAddress,
      invitedByAddress: inv.invitedByAddress,
      shareBps: inv.shareBps,
      /** Convenience: 10000 bps = 100%. */
      sharePercent: inv.shareBps / 100,
      status: inv.status,
      proposedAt: inv.proposedAt,
      acceptedAt: inv.acceptedAt,
    };
  }
}
