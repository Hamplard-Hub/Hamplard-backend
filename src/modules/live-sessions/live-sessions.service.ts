import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { UpdateSessionDto } from './dto/update-session.dto';
import { EnrollmentStatus, LiveSessionStatus, UserRole } from '@prisma/client';

/** Cap on scheduled sessions scanned when checking instructor overlap (issue #592). */
const MAX_AVAILABILITY_CHECK_SESSIONS = 500;

@Injectable()
export class LiveSessionsService {
  private readonly logger = new Logger(LiveSessionsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Schedule a new live session for a course.
   */
  async scheduleSession(user: any, dto: CreateSessionDto) {
    const course = await this.prisma.course.findUnique({
      where: { id: dto.courseId },
      include: { instructor: true },
    });

    if (!course) {
      throw new NotFoundException('Course not found');
    }

    const instructorAddr = user.stellarAddress || user.address || course.instructorAddress;
    if (
      course.instructor.id !== user.id &&
      course.instructorAddress !== user.stellarAddress
    ) {
      throw new ForbiddenException('Only the course instructor can schedule live sessions');
    }

    const scheduledDate = new Date(dto.scheduledAt);
    const durationMins = dto.durationMinutes ?? 60;
    const endDate = new Date(scheduledDate.getTime() + durationMins * 60 * 1000);

    // Validate instructor availability (check overlapping non-cancelled sessions)
    await this.validateInstructorAvailability(
      course.instructorAddress,
      scheduledDate,
      endDate,
    );

    const session = await this.prisma.liveSession.create({
      data: {
        courseId: dto.courseId,
        instructorAddress: course.instructorAddress,
        title: dto.title,
        description: dto.description,
        scheduledAt: scheduledDate,
        durationMinutes: durationMins,
        capacity: dto.capacity ?? 50,
        meetingUrl: dto.meetingUrl,
        status: LiveSessionStatus.SCHEDULED,
      },
    });

    this.logger.log(
      `Live session scheduled: ${session.id} for course ${dto.courseId} at ${scheduledDate}`,
    );

    return session;
  }

  /**
   * Update or reschedule a live session.
   */
  async updateSession(user: any, sessionId: string, dto: UpdateSessionDto) {
    const session = await this.prisma.liveSession.findUnique({
      where: { id: sessionId },
      include: {
        course: {
          include: { instructor: true },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Live session not found');
    }

    if (
      session.course.instructorAddress !== user.stellarAddress &&
      session.course.instructor.id !== user.id
    ) {
      throw new ForbiddenException('Only the session instructor can update session details');
    }

    let newScheduledAt = session.scheduledAt;
    let status = dto.status ?? session.status;

    if (dto.scheduledAt) {
      newScheduledAt = new Date(dto.scheduledAt);
      if (newScheduledAt.getTime() !== session.scheduledAt.getTime()) {
        status = LiveSessionStatus.RESCHEDULED;

        const duration = dto.durationMinutes ?? session.durationMinutes;
        const endDate = new Date(newScheduledAt.getTime() + duration * 60 * 1000);

        await this.validateInstructorAvailability(
          session.instructorAddress,
          newScheduledAt,
          endDate,
          sessionId,
        );
      }
    }

    return this.prisma.liveSession.update({
      where: { id: sessionId },
      data: {
        title: dto.title ?? session.title,
        description: dto.description ?? session.description,
        scheduledAt: newScheduledAt,
        durationMinutes: dto.durationMinutes ?? session.durationMinutes,
        capacity: dto.capacity ?? session.capacity,
        meetingUrl: dto.meetingUrl ?? session.meetingUrl,
        status,
      },
    });
  }

  /**
   * Cancel a live session.
   */
  async cancelSession(user: any, sessionId: string) {
    return this.updateSession(user, sessionId, {
      status: LiveSessionStatus.CANCELLED,
    });
  }

  /**
   * RSVP to a live session.
   *
   * The capacity check and RSVP insert run inside a single serializable
   * transaction so concurrent requests cannot overbook the session.
   */
  async rsvpToSession(user: any, sessionId: string) {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Lock the session row so concurrent RSVPs serialize on capacity.
          const lockedRows = await tx.$queryRaw<
            Array<{ id: string; capacity: number; courseId: string }>
          >`SELECT id, capacity, "courseId" FROM live_sessions WHERE id = ${sessionId} FOR UPDATE`;

          const locked = lockedRows[0];
          if (!locked) {
            throw new NotFoundException('Live session not found');
          }

          // Verify enrollment
          const enrollment = await tx.enrollment.findUnique({
            where: {
              studentId_courseId: {
                studentId: user.id,
                courseId: locked.courseId,
              },
            },
          });

          if (!enrollment) {
            throw new ForbiddenException(
              'Only enrolled students can RSVP to live sessions',
            );
          }

          // Check capacity
          const rsvpCount = await tx.liveSessionRsvp.count({
            where: { sessionId },
          });

          if (rsvpCount >= locked.capacity) {
            throw new ConflictException('Live session is full');
          }

          return tx.liveSessionRsvp.create({
            data: {
              sessionId,
              studentId: user.id,
            },
          });
        },
        {
          isolationLevel: 'Serializable',
        },
      );
    } catch (error: any) {
      if (error?.code === 'P2002') {
        throw new ConflictException('You have already RSVPed to this live session');
      }
      throw error;
    }
  }

  /**
   * Cancel an RSVP to a live session.
   */
  async cancelRsvp(user: any, sessionId: string) {
    const session = await this.prisma.liveSession.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Live session not found');
    }

    const rsvp = await this.prisma.liveSessionRsvp.findUnique({
      where: {
        sessionId_studentId: {
          sessionId,
          studentId: user.id,
        },
      },
    });

    if (!rsvp) {
      throw new NotFoundException('RSVP not found');
    }

    return this.prisma.liveSessionRsvp.delete({
      where: {
        sessionId_studentId: {
          sessionId,
          studentId: user.id,
        },
      },
    });
  }

  /**
   * List upcoming sessions for a course or instructor (paginated).
   */
  async getUpcomingSessions(
    courseId?: string,
    instructorAddress?: string,
    user?: any,
    page = 1,
    limit = 20,
  ) {
    const where: any = {
      status: { in: [LiveSessionStatus.SCHEDULED, LiveSessionStatus.RESCHEDULED] },
      scheduledAt: { gte: new Date() },
    };

    if (courseId) where.courseId = courseId;
    if (instructorAddress) where.instructorAddress = instructorAddress;

    const pageNum = Math.max(1, page);
    const pageLimit = Math.min(100, Math.max(1, limit));
    const skip = (pageNum - 1) * pageLimit;

    const [sessions, total] = await Promise.all([
      this.prisma.liveSession.findMany({
        where,
        include: {
          course: {
            select: {
              id: true,
              title: true,
              thumbnailUrl: true,
              instructor: { select: { id: true } },
            },
          },
        },
        orderBy: { scheduledAt: 'asc' },
        skip,
        take: pageLimit,
      }),
      this.prisma.liveSession.count({ where }),
    ]);

    return {
      data: await this.shapeSessionResponses(sessions, user),
      meta: {
        total,
        page: pageNum,
        limit: pageLimit,
        totalPages: Math.ceil(total / pageLimit),
      },
    };
  }

  async getSessionById(sessionId: string, user?: any) {
    const session = await this.prisma.liveSession.findUnique({
      where: { id: sessionId },
      include: {
        course: {
          select: {
            id: true,
            title: true,
            thumbnailUrl: true,
            instructor: { select: { id: true } },
          },
        },
      },
    });
    if (!session) throw new NotFoundException('Live session not found');
    return (await this.shapeSessionResponses([session], user))[0];
  }

  private async shapeSessionResponses(sessions: any[], user?: any) {
    const isAdmin = user?.role === UserRole.ADMIN;
    const instructorSessionIds = new Set<string>();

    for (const session of sessions) {
      const address = user?.stellarAddress ?? user?.address;
      if (
        user?.id &&
        (session.course?.instructor?.id === user.id ||
          (address && session.instructorAddress === address))
      ) {
        instructorSessionIds.add(session.id);
      }
    }

    const courseIdsNeedingEnrollment = [
      ...new Set(
        sessions
          .filter((session) => !isAdmin && !instructorSessionIds.has(session.id))
          .map((session) => session.courseId),
      ),
    ];
    const enrolledCourseIds = new Set<string>();

    if (user?.id && courseIdsNeedingEnrollment.length > 0) {
      const enrollments = await this.prisma.enrollment.findMany({
        where: {
          studentId: user.id,
          courseId: { in: courseIdsNeedingEnrollment },
          status: { not: EnrollmentStatus.REFUNDED },
        },
        select: { courseId: true },
        // At most one enrollment per (student, course).
        take: courseIdsNeedingEnrollment.length,
      });
      for (const enrollment of enrollments) enrolledCourseIds.add(enrollment.courseId);
    }

    return sessions.map((session) => {
      const canViewMeetingUrl =
        isAdmin ||
        instructorSessionIds.has(session.id) ||
        enrolledCourseIds.has(session.courseId);
      const { meetingUrl, course, ...sessionSummary } = session;

      return {
        ...sessionSummary,
        ...(canViewMeetingUrl ? { meetingUrl } : {}),
        course: course
          ? { id: course.id, title: course.title, thumbnailUrl: course.thumbnailUrl }
          : null,
      };
    });
  }

  /**
   * Helper to ensure no overlapping active sessions exist for an instructor.
   */
  private async validateInstructorAvailability(
    instructorAddress: string,
    start: Date,
    end: Date,
    excludeSessionId?: string,
  ) {
    // Only sessions that start before the new one ends can overlap it; the
    // instructor's upcoming schedule is small, the cap guards runaway data.
    const existingSessions = await this.prisma.liveSession.findMany({
      where: {
        instructorAddress,
        status: { in: [LiveSessionStatus.SCHEDULED, LiveSessionStatus.RESCHEDULED] },
        id: excludeSessionId ? { not: excludeSessionId } : undefined,
        scheduledAt: { lt: end },
      },
      orderBy: { scheduledAt: 'desc' },
      take: MAX_AVAILABILITY_CHECK_SESSIONS,
    });

    for (const session of existingSessions) {
      const sessStart = session.scheduledAt;
      const sessEnd = new Date(
        sessStart.getTime() + session.durationMinutes * 60 * 1000,
      );

      // Check overlap: (start < sessEnd) && (end > sessStart)
      if (start < sessEnd && end > sessStart) {
        throw new ConflictException(
          `Instructor has an overlapping live session scheduled (${session.title})`,
        );
      }
    }
  }
}
