import { NotFoundException } from '@nestjs/common';
import { WaitlistsService } from './waitlists.service';

/**
 * Issue #635 — GET /courses/:courseId/waitlist/position.
 *
 * Rows are written by the event pipeline; this API only exposes the
 * caller's own entry and its FIFO position among WAITING students.
 */
describe('WaitlistsService (issue #635)', () => {
  let service: WaitlistsService;

  const mockPrisma = {
    course: { findUnique: jest.fn() },
    waitlistEntry: { findUnique: jest.fn(), count: jest.fn() },
  };

  const course = { id: 'COURSE-1', title: 'Tailoring 101' };
  const entry = {
    id: 'entry-9',
    courseId: 'COURSE-1',
    studentId: 'user-1',
    status: 'WAITING',
    enqueuedAt: new Date('2026-12-01T10:00:00Z'),
    readyAt: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new WaitlistsService(mockPrisma as any);
    mockPrisma.course.findUnique.mockResolvedValue(course);
  });

  it('returns a 1-based position among earlier WAITING entries', async () => {
    mockPrisma.waitlistEntry.findUnique.mockResolvedValue(entry);
    mockPrisma.waitlistEntry.count
      .mockResolvedValueOnce(4) // students waiting ahead
      .mockResolvedValueOnce(6); // total waiting

    const result = await service.getPosition('COURSE-1', 'user-1');

    expect(result).toEqual({
      courseId: 'COURSE-1',
      courseTitle: 'Tailoring 101',
      status: 'WAITING',
      position: 5,
      totalWaiting: 6,
      enqueuedAt: entry.enqueuedAt,
      readyAt: null,
    });
    // Position counts only WAITING entries queued strictly earlier
    // (with the entry id as a deterministic tie-break).
    expect(mockPrisma.waitlistEntry.count).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          courseId: 'COURSE-1',
          status: 'WAITING',
          OR: [
            { enqueuedAt: { lt: entry.enqueuedAt } },
            { enqueuedAt: entry.enqueuedAt, id: { lt: entry.id } },
          ],
        }),
      }),
    );
  });

  it('returns a null position for a promoted (READY) entry', async () => {
    mockPrisma.waitlistEntry.findUnique.mockResolvedValue({
      ...entry,
      status: 'READY',
      readyAt: new Date('2026-12-02T09:00:00Z'),
    });
    mockPrisma.waitlistEntry.count.mockResolvedValue(0);

    const result = await service.getPosition('COURSE-1', 'user-1');

    expect(result.status).toBe('READY');
    expect(result.position).toBeNull();
    expect(result.readyAt).toEqual(new Date('2026-12-02T09:00:00Z'));
  });

  it("never exposes another student's entry (404 when not on the list)", async () => {
    mockPrisma.waitlistEntry.findUnique.mockResolvedValue(null);

    await expect(service.getPosition('COURSE-1', 'user-2')).rejects.toThrow(NotFoundException);
  });

  it('404s for an unknown course even if a stale entry exists', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(null);
    mockPrisma.waitlistEntry.findUnique.mockResolvedValue(entry);

    await expect(service.getPosition('COURSE-X', 'user-1')).rejects.toThrow(NotFoundException);
  });
});
