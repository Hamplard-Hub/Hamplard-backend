/**
 * Runs the real aggregate SQL for GET /coupons/:id/stats against Postgres.
 * Skipped unless TEST_DATABASE_URL points at a database with the current schema
 * (e.g. `prisma db push`). It creates and removes its own rows.
 */
import { PrismaClient, UserRole } from '@prisma/client';
import { CouponsService } from './coupons.service';

const url = process.env.TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb('CouponsService.getStats against Postgres (#496)', () => {
  // describe.skip still runs this callback, so never construct the client without a URL.
  const prisma = new PrismaClient(url ? { datasources: { db: { url } } } : undefined);
  const service = new CouponsService(prisma as any);
  const tag = `stats-${Date.now()}`;
  const ids: Record<string, string> = {};

  const mkEnrollment = (key: string, student: string, data: Record<string, unknown>) =>
    prisma.enrollment.create({
      data: { studentId: student, courseId: ids.course, amountPaid: 0, ...data } as any,
    });

  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: { stellarAddress: `${tag}-o`, role: UserRole.INSTRUCTOR } as any,
    });
    ids.owner = owner.id;
    const students = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((k) =>
        prisma.user.create({
          data: { stellarAddress: `${tag}-${k}`, role: UserRole.STUDENT } as any,
        }),
      ),
    );
    students.forEach((s, i) => (ids[`s${i}`] = s.id));
    const course = await prisma.course.create({
      data: {
        id: `${tag}-course`,
        instructorAddress: `${tag}-o`,
        title: 't',
        category: 'c',
        price: 100,
      } as any,
    });
    ids.course = course.id;
    const coupon = await prisma.coupon.create({
      data: {
        code: tag.toUpperCase(),
        discountType: 'PERCENTAGE',
        discountValue: 10,
        createdById: owner.id,
      } as any,
    });
    ids.coupon = coupon.id;

    // s0: paid 90 (+ tax 0.10 inside), day 1.   s1: paid 80.10, day 1, partial refund 20.05 processed.
    // s2: fully REFUNDED enrollment, day 2.     s3: redemption without any enrollment, day 2.
    // s4: pending (unprocessed) refund only -> still full revenue, day 2.
    const e0 = await mkEnrollment('e0', ids.s0, { amountPaid: '90.10', taxAmount: '0.10' });
    const e1 = await mkEnrollment('e1', ids.s1, { amountPaid: '80.10' });
    await mkEnrollment('e2', ids.s2, { amountPaid: '70', status: 'REFUNDED' });
    const e4 = await mkEnrollment('e4', ids.s4, { amountPaid: '60.30' });
    await prisma.refund.create({
      data: {
        enrollmentId: e1.id,
        studentId: ids.s1,
        reason: 'x',
        requestedAmount: '20.05',
        approvedAmount: '20.05',
        status: 'PROCESSED',
      },
    });
    await prisma.refund.create({
      data: {
        enrollmentId: e4.id,
        studentId: ids.s4,
        reason: 'x',
        requestedAmount: '10',
        status: 'PENDING',
      },
    });
    const d1 = new Date('2027-01-01T23:59:59Z');
    const d2 = new Date('2027-01-02T00:00:01Z');
    const red = (u: string, discount: string, redeemedAt: Date) =>
      prisma.couponRedemption.create({
        data: { couponId: coupon.id, userId: u, courseId: course.id, discount, redeemedAt },
      });
    await red(ids.s0, '10.10', d1);
    await red(ids.s1, '9.90', d1);
    await red(ids.s2, '7.00', d2);
    await red(ids.s3, '5.00', d2);
    await red(ids.s4, '6.70', d2);
    void e0;
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({ where: { studentId: { in: [ids.s1, ids.s4] } } });
    await prisma.couponRedemption.deleteMany({ where: { couponId: ids.coupon } });
    await prisma.enrollment.deleteMany({ where: { courseId: ids.course } });
    await prisma.coupon.delete({ where: { id: ids.coupon } });
    await prisma.course.delete({ where: { id: ids.course } });
    await prisma.user.deleteMany({ where: { stellarAddress: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  it('computes redemptions, revenue, discount and UTC daily buckets from financial records', async () => {
    const r = await service.getStats(ids.coupon, { id: ids.owner, role: UserRole.INSTRUCTOR });
    expect(r.totalRedemptions).toBe(3); // s0, s1, s4 valid; s2 refunded; s3 has no enrollment
    expect(r.refundedRedemptions).toBe(1);
    // revenue: (90.10-0.10) + (80.10-20.05) + 60.30 = 90 + 60.05 + 60.30
    expect(r.revenue).toBe('210.35');
    expect(r.discountGiven).toBe('26.70'); // 10.10 + 9.90 + 6.70
    expect(r.daily).toEqual([
      { date: '2027-01-01', redemptions: 2, revenue: '150.05', discountGiven: '20.00' },
      { date: '2027-01-02', redemptions: 1, revenue: '60.30', discountGiven: '6.70' },
    ]);
  });

  it('returns zeros for a coupon with no redemptions', async () => {
    const empty = await prisma.coupon.create({
      data: {
        code: `${tag}-E`.toUpperCase(),
        discountType: 'PERCENTAGE',
        discountValue: 5,
        createdById: ids.owner,
      } as any,
    });
    const r = await service.getStats(empty.id, { id: ids.owner, role: UserRole.INSTRUCTOR });
    expect(r).toMatchObject({
      totalRedemptions: 0,
      revenue: '0.00',
      discountGiven: '0.00',
      daily: [],
    });
    await prisma.coupon.delete({ where: { id: empty.id } });
  });
});
