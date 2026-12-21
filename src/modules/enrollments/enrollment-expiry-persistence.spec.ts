// drip-schedule.service has an unrelated broken import on main; stub it so this
// suite only exercises expiry handling in EnrollmentsService.
jest.mock('../lessons/drip-schedule.service', () => ({ DripScheduleService: class {} }));

import { EnrollmentsService } from './enrollments.service';

describe('EnrollmentsService expiry persistence (#638)', () => {
  const prisma: any = {
    payment: { findUnique: jest.fn().mockResolvedValue(null) },
    user: { findUnique: jest.fn().mockResolvedValue({ stellarAddress: 'GSTUDENT' }) },
    course: { findUnique: jest.fn().mockResolvedValue({ price: 10 }) },
  };
  const stellar: any = {
    getContractId: jest.fn().mockReturnValue('CONTRACT'),
    verifyEnrollmentTransaction: jest.fn(),
  };
  const service = new EnrollmentsService(
    prisma,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    stellar,
    {} as any,
    {} as any,
    {} as any,
  );

  it('returns on-chain expiry ledger and time alongside the amount', async () => {
    const expiresAt = new Date('2027-06-01T00:00:00Z');
    stellar.verifyEnrollmentTransaction.mockResolvedValue({
      amountPaid: 10,
      expiryLedger: 5000,
      expiresAt,
    });
    await expect(service.verifyPaymentTransactionDetails('tx', 's1', 'c1')).resolves.toEqual({
      amountPaid: 10,
      expiryLedger: 5000,
      expiresAt,
    });
  });

  it('keeps unknown expiry as null rather than inventing one', async () => {
    stellar.verifyEnrollmentTransaction.mockResolvedValue({ amountPaid: 10 });
    await expect(service.verifyPaymentTransactionDetails('tx', 's1', 'c1')).resolves.toEqual({
      amountPaid: 10,
      expiryLedger: null,
      expiresAt: null,
    });
  });

  it('verifyPaymentTransaction still returns just the amount', async () => {
    stellar.verifyEnrollmentTransaction.mockResolvedValue({
      amountPaid: 10,
      expiryLedger: 1,
      expiresAt: null,
    });
    await expect(service.verifyPaymentTransaction('tx', 's1', 'c1')).resolves.toBe(10);
  });
});
