import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { CouponsService } from './coupons.service';
import { CouponsController } from './coupons.controller';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';

describe('CouponsService.getStats (#496)', () => {
  const coupon = { id: 'c1', code: 'SAVE', createdById: 'owner' };
  const owner = { id: 'owner', role: UserRole.INSTRUCTOR };
  const other = { id: 'other', role: UserRole.INSTRUCTOR };
  const admin = { id: 'admin', role: UserRole.ADMIN };

  let prisma: any;
  let service: CouponsService;

  beforeEach(() => {
    prisma = {
      coupon: { findUnique: jest.fn().mockResolvedValue(coupon) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    service = new CouponsService(prisma);
  });

  it('allows the coupon owner', async () => {
    await expect(service.getStats('c1', owner)).resolves.toMatchObject({
      couponId: 'c1',
      code: 'SAVE',
    });
  });

  it('allows an administrator', async () => {
    await expect(service.getStats('c1', admin)).resolves.toBeDefined();
  });

  it('denies another instructor before running any aggregate query', async () => {
    await expect(service.getStats('c1', other)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns 404 for a nonexistent coupon without querying stats', async () => {
    prisma.coupon.findUnique.mockResolvedValue(null);
    await expect(service.getStats('nope', admin)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns zeros and an empty breakdown for an empty history', async () => {
    const r = await service.getStats('c1', owner);
    expect(r).toMatchObject({
      totalRedemptions: 0,
      refundedRedemptions: 0,
      revenue: '0.00',
      discountGiven: '0.00',
      daily: [],
      currency: 'USDC',
    });
  });

  it('aggregates daily rows into totals using exact decimal arithmetic', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { day: '2027-01-01', redemptions: 2, refunded: 0, revenue: '0.1', discount: '0.1' },
      { day: '2027-01-02', redemptions: 1, refunded: 1, revenue: '0.2', discount: '0.2' },
    ]);
    const r = await service.getStats('c1', owner);
    expect(r.totalRedemptions).toBe(3);
    expect(r.refundedRedemptions).toBe(1);
    expect(r.revenue).toBe('0.30'); // 0.1 + 0.2 is 0.30000000000000004 in floats
    expect(r.discountGiven).toBe('0.30');
    expect(r.daily).toEqual([
      { date: '2027-01-01', redemptions: 2, revenue: '0.10', discountGiven: '0.10' },
      { date: '2027-01-02', redemptions: 1, revenue: '0.20', discountGiven: '0.20' },
    ]);
  });

  it('keeps large sums exact', async () => {
    prisma.$queryRaw.mockResolvedValue([
      {
        day: '2027-01-01',
        redemptions: 1,
        refunded: 0,
        revenue: '9007199254740993.10',
        discount: '1.005',
      },
    ]);
    const r = await service.getStats('c1', admin);
    expect(r.revenue).toBe('9007199254740993.10');
  });

  it('does not claim a conversion rate', async () => {
    const r = await service.getStats('c1', owner);
    expect(r.conversion.available).toBe(false);
    expect(r).not.toHaveProperty('conversionRate');
  });

  it('scopes the aggregate query to the coupon id only', async () => {
    await service.getStats('c1', owner);
    const sql = prisma.$queryRaw.mock.calls[0][0];
    expect(sql.values).toEqual(['c1']);
    expect(sql.sql).toContain("e.status <> 'REFUNDED'");
    expect(sql.sql).toContain("status = 'PROCESSED'");
  });
});

describe('CouponsController GET :id/stats guards (#496)', () => {
  it('requires authentication and an ADMIN/INSTRUCTOR role', () => {
    const classGuards = Reflect.getMetadata('__guards__', CouponsController);
    expect(classGuards).toContain(JwtAuthGuard);
    const handler = CouponsController.prototype.getStats;
    expect(Reflect.getMetadata('__guards__', handler)).toContain(RolesGuard);
    expect(Reflect.getMetadata('path', handler)).toBe(':id/stats');
    const roles = Reflect.getMetadata('roles', handler);
    expect([...roles].sort()).toEqual([UserRole.ADMIN, UserRole.INSTRUCTOR].sort());
  });
});
