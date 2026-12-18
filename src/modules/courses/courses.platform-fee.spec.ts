import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AuditAction, AuditTargetType } from '@prisma/client';
import { CoursesService } from './courses.service';

/** Issue #476 — admin platform fee override is validated and audit-logged. */
describe('CoursesService.setPlatformFee', () => {
  const tx = {
    course: { update: jest.fn() },
    adminAuditLog: { create: jest.fn() },
  };
  const prisma = {
    course: { findUnique: jest.fn() },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const cache = { invalidateNamespace: jest.fn().mockResolvedValue(undefined) };

  let service: CoursesService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CoursesService(
      prisma as any, {} as any, {} as any, {} as any, cache as any, {} as any, {} as any,
    );
    prisma.course.findUnique.mockResolvedValue({ id: 'COURSE-1', title: 'Tailoring', platformFeePercent: 20 });
    tx.course.update.mockResolvedValue({ id: 'COURSE-1', platformFeePercent: 15 });
    tx.adminAuditLog.create.mockResolvedValue({});
  });

  it('updates the fee and records the change in the audit log', async () => {
    const result = await service.setPlatformFee('COURSE-1', 15, 'admin-1', '10.0.0.1');

    expect(tx.course.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'COURSE-1' },
      data: { platformFeePercent: 15 },
    }));
    expect(tx.adminAuditLog.create).toHaveBeenCalledWith({
      data: {
        actorId: 'admin-1',
        action: AuditAction.COURSE_PLATFORM_FEE_CHANGED,
        targetType: AuditTargetType.COURSE,
        targetId: 'COURSE-1',
        metadata: { courseTitle: 'Tailoring', previousPlatformFeePercent: 20, platformFeePercent: 15 },
        ipAddress: '10.0.0.1',
      },
    });
    expect(cache.invalidateNamespace).toHaveBeenCalled();
    expect(result).toEqual({ id: 'COURSE-1', platformFeePercent: 15, previousPlatformFeePercent: 20 });
  });

  it.each([-1, 101, 12.5])('rejects %s without writing anything', async (fee) => {
    await expect(service.setPlatformFee('COURSE-1', fee, 'admin-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown course', async () => {
    prisma.course.findUnique.mockResolvedValue(null);

    await expect(service.setPlatformFee('NOPE', 15, 'admin-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
