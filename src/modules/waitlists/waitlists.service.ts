import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';

/**
 * Waitlist read API (issue #635).
 *
 * Rows are written exclusively by the chain event handlers in EventsService
 * (waitlist_joined / waitlist_left / waitlist_ready / student_enrolled);
 * this service only exposes the caller's own position.
 */
@Injectable()
export class WaitlistsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The authenticated student's waitlist position for a course, following the
   * contract's FIFO ordering (join order among current WAITING members).
   *
   * Returns only the caller's own entry — never another student's data.
   * Throws 404 for an unknown course or when the caller is not on the
   * waitlist (the repository's standard not-found convention).
   */
  async getPosition(courseId: string, userId: string) {
    const [course, entry] = await Promise.all([
      this.prisma.course.findUnique({
        where: { id: courseId },
        select: { id: true, title: true },
      }),
      this.prisma.waitlistEntry.findUnique({
        where: { courseId_studentId: { courseId, studentId: userId } },
      }),
    ]);

    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    if (!entry) {
      throw new NotFoundException('You are not on the waitlist for this course');
    }

    // Position = how many WAITING entries joined before this one, + 1.
    // Only WAITING entries occupy the on-chain list; READY students have
    // been promoted off it, and LEFT/ENROLLED entries are historical.
    let position: number | null = null;
    if (entry.status === 'WAITING') {
      const ahead = await this.prisma.waitlistEntry.count({
        where: {
          courseId,
          status: 'WAITING',
          OR: [
            { enqueuedAt: { lt: entry.enqueuedAt } },
            { enqueuedAt: entry.enqueuedAt, id: { lt: entry.id } },
          ],
        },
      });
      position = ahead + 1;
    }

    const totalWaiting = await this.prisma.waitlistEntry.count({
      where: { courseId, status: 'WAITING' },
    });

    return {
      courseId: course.id,
      courseTitle: course.title,
      status: entry.status,
      /**1-based position among waiting students; null once promoted/left. */
      position,
      totalWaiting,
      enqueuedAt: entry.enqueuedAt,
      readyAt: entry.readyAt,
    };
  }
}
