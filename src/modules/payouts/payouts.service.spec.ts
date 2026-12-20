import { Test, TestingModule } from '@nestjs/testing';
import { PayoutsService } from './payouts.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { KycService } from '../kyc/kyc.service';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PayoutFrequency, PayoutStatus, UserRole } from '@prisma/client';
import { Keypair } from '@stellar/stellar-sdk';
import { UpdatePayoutScheduleDto } from './dto/update-payout-schedule.dto';

describe('PayoutsService', () => {
  let service: PayoutsService;
  let prisma: any;

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    payoutSchedule: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    enrollment: { findMany: jest.fn() },
    payout: {
      findMany: jest.fn(),
      count: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      aggregate: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const mockKyc = {
    getVerificationStatus: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayoutsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: KycService, useValue: mockKyc },
      ],
    }).compile();

    service = module.get<PayoutsService>(PayoutsService);
    prisma = module.get(PrismaService);
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((arg: any) =>
      Array.isArray(arg) ? Promise.all(arg) : arg(mockPrisma),
    );
    mockPrisma.enrollment.findMany.mockResolvedValue([]);
    mockPrisma.payout.aggregate.mockResolvedValue({ _sum: { amount: null } });
  });

  describe('payout schedule', () => {
    const wallet = Keypair.random().publicKey();
    const existing = {
      instructorId: 'instructor-1',
      frequency: PayoutFrequency.MONTHLY,
      isActive: true,
    };

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-31T12:00:00.000Z'));
      mockPrisma.payoutSchedule.findUnique.mockResolvedValue(null);
      mockPrisma.user.findUnique.mockResolvedValue({ stellarAddress: wallet });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('returns 404 when no schedule exists', async () => {
      await expect(service.getSchedule('instructor-1')).rejects.toThrow(NotFoundException);
    });

    it.each<[PayoutFrequency, string]>([
      [PayoutFrequency.WEEKLY, '2026-02-07T12:00:00.000Z'],
      [PayoutFrequency.BIWEEKLY, '2026-02-14T12:00:00.000Z'],
      [PayoutFrequency.MONTHLY, '2026-02-28T12:00:00.000Z'],
    ])('creates a %s schedule paid to the instructor wallet', async (frequency, nextPayoutDate) => {
      await service.saveSchedule('instructor-1', { frequency, minimumThreshold: 25 });

      expect(mockPrisma.payoutSchedule.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          instructorId: 'instructor-1',
          frequency,
          minimumThreshold: 25,
          stellarAddress: wallet,
          nextPayoutDate: new Date(nextPayoutDate),
        }),
      });
    });

    it('requires an address when the instructor has no wallet', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ stellarAddress: null });

      await expect(service.saveSchedule('instructor-1', {})).rejects.toThrow(BadRequestException);
      expect(mockPrisma.payoutSchedule.create).not.toHaveBeenCalled();
    });

    it('rejects an invalid payout address', async () => {
      await expect(
        service.saveSchedule('instructor-1', { stellarAddress: 'GNOTREAL' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('keeps the next payout date when only the threshold changes', async () => {
      mockPrisma.payoutSchedule.findUnique.mockResolvedValue(existing);

      await service.saveSchedule('instructor-1', { minimumThreshold: 50 });

      const { data } = mockPrisma.payoutSchedule.update.mock.calls[0][0];
      expect(data.minimumThreshold).toBe(50);
      expect(data).not.toHaveProperty('nextPayoutDate');
    });

    it.each<[string, object, UpdatePayoutScheduleDto, string]>([
      ['the frequency changes', existing, { frequency: PayoutFrequency.WEEKLY }, '2026-02-07T12:00:00.000Z'],
      ['it is re-enabled', { ...existing, isActive: false }, { isActive: true }, '2026-02-28T12:00:00.000Z'],
    ])('restarts the cycle when %s', async (_case, schedule, dto, nextPayoutDate) => {
      mockPrisma.payoutSchedule.findUnique.mockResolvedValue(schedule);

      await service.saveSchedule('instructor-1', dto);

      expect(mockPrisma.payoutSchedule.update).toHaveBeenCalledWith({
        where: { instructorId: 'instructor-1' },
        data: expect.objectContaining({ nextPayoutDate: new Date(nextPayoutDate) }),
      });
    });
  });

  it('should prevent non-owners and non-admins from viewing payout history', async () => {
    const requestingUser = { id: 'user-2', role: UserRole.STUDENT };
    await expect(
      service.getInstructorPayoutHistory(requestingUser, 'instructor-1', {}),
    ).rejects.toThrow(ForbiddenException);
  });

  it('should return payout history for requesting instructor', async () => {
    const requestingUser = { id: 'instructor-1', role: UserRole.INSTRUCTOR };
    const payouts = [
      {
        id: 'pay-1',
        instructorId: 'instructor-1',
        amount: 150.0,
        status: PayoutStatus.COMPLETED,
      },
    ];

    mockPrisma.$transaction.mockResolvedValue([payouts, 1]);

    const res = await service.getInstructorPayoutHistory(
      requestingUser,
      'instructor-1',
      {},
    );

    expect(res.data).toHaveLength(1);
    expect(res.meta.total).toBe(1);
  });

  it('calculates the available balance from enrollment fee snapshots, refunds, and payouts', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'instructor-1' });
    mockPrisma.enrollment.findMany.mockResolvedValue([
      {
        amountPaid: 125,
        platformFeePercent: 20,
        refunds: [{ approvedAmount: 10 }],
      },
    ]);
    mockPrisma.payout.aggregate.mockResolvedValue({ _sum: { amount: 40 } });

    await expect(
      service.getInstructorBalance(
        { id: 'instructor-1', role: UserRole.INSTRUCTOR },
        'instructor-1',
      ),
    ).resolves.toEqual({
      instructorId: 'instructor-1',
      currency: 'USDC',
      totalEarned: 100,
      totalRefunded: 10,
      totalPayouts: 40,
      availableBalance: 50,
    });
  });

  it('should track payout status transitions', async () => {
    mockPrisma.payout.findUnique.mockResolvedValue({
      id: 'pay-1',
      status: PayoutStatus.PENDING,
      txHash: null,
    });
    mockPrisma.payout.update.mockResolvedValue({
      id: 'pay-1',
      status: PayoutStatus.COMPLETED,
      txHash: '0x123',
    });

    const res = await service.updatePayoutStatus('pay-1', {
      status: PayoutStatus.COMPLETED,
      txHash: '0x123',
    });

    expect(res.status).toBe(PayoutStatus.COMPLETED);
    expect(res.txHash).toBe('0x123');
  });

  describe('createPayout KYC gate', () => {
    const dto: any = { instructorId: 'instructor-1', amount: 100 };

    it('should reject payout creation for an unverified instructor', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'instructor-1' });
      mockKyc.getVerificationStatus.mockResolvedValue({
        isVerified: false,
        status: 'PENDING',
        adminNotes: null,
        reviewedAt: null,
      });

      await expect(service.createPayout(dto)).rejects.toThrow(ForbiddenException);
      expect(mockKyc.getVerificationStatus).toHaveBeenCalledWith('instructor-1');
      expect(mockPrisma.payout.create).not.toHaveBeenCalled();
    });

    it('should reject payout creation after KYC verification is revoked', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'instructor-1' });
      mockKyc.getVerificationStatus.mockResolvedValue({
        isVerified: false,
        status: 'REVOKED',
        adminNotes: 'Fraudulent document',
        reviewedAt: new Date(),
      });

      await expect(service.createPayout(dto)).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.payout.create).not.toHaveBeenCalled();
    });

    it('should reject payout creation when no KYC submission exists', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'instructor-1' });
      mockKyc.getVerificationStatus.mockResolvedValue({
        isVerified: false,
        status: null,
        adminNotes: null,
        reviewedAt: null,
      });

      await expect(service.createPayout(dto)).rejects.toThrow(
        /KYC/i,
      );
      expect(mockPrisma.payout.create).not.toHaveBeenCalled();
    });

    it('should create a payout for a KYC-verified instructor', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'instructor-1' });
      mockKyc.getVerificationStatus.mockResolvedValue({
        isVerified: true,
        status: 'APPROVED',
        adminNotes: null,
        reviewedAt: new Date(),
      });
      mockPrisma.payout.create.mockResolvedValue({
        id: 'pay-1',
        instructorId: 'instructor-1',
        amount: 100,
        status: PayoutStatus.PENDING,
      });
      mockPrisma.enrollment.findMany.mockResolvedValue([
        { amountPaid: 125, platformFeePercent: 20, refunds: [] },
      ]);

      const res = await service.createPayout(dto);

      expect(res.id).toBe('pay-1');
      expect(mockPrisma.payout.create).toHaveBeenCalled();
    });

    it('rejects a payout that exceeds net earnings after fees, refunds, and prior payouts', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'instructor-1' });
      mockKyc.getVerificationStatus.mockResolvedValue({ isVerified: true });
      mockPrisma.enrollment.findMany.mockResolvedValue([
        {
          amountPaid: 125,
          platformFeePercent: 20,
          refunds: [{ approvedAmount: 10 }],
        },
      ]);
      mockPrisma.payout.aggregate.mockResolvedValue({ _sum: { amount: 40 } });

      await expect(
        service.createPayout({ instructorId: 'instructor-1', amount: 51 }),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrisma.payout.create).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when the instructor does not exist', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(service.createPayout(dto)).rejects.toThrow(NotFoundException);
      expect(mockKyc.getVerificationStatus).not.toHaveBeenCalled();
    });
  });
});
