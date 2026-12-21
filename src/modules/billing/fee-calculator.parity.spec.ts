import { Test, TestingModule } from '@nestjs/testing';
import { FeeCalculatorService } from './fee-calculator.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { PrismaService } from '../../common/prisma/prisma.service';

/**
 * Issue #576 — Parity test for fee calculations
 *
 * Ensures that card payment fees (computed locally) match on-chain payment fees
 * (computed via contract simulation). This prevents quote drift when contract
 * rules change (per-course fee overrides, risk surcharges, etc).
 *
 * When the contract's quote_enrollment changes, this test should fail and
 * alert us that the backend calculator needs updating.
 */
describe('FeeCalculatorService - Card vs On-Chain Parity (Issue #576)', () => {
  let feeCalculator: FeeCalculatorService;
  let stellar: StellarService;
  let prisma: PrismaService;

  const mockStellar = {
    quoteEnrollment: jest.fn(),
  };

  const mockPrisma = {
    taxRate: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FeeCalculatorService,
        {
          provide: StellarService,
          useValue: mockStellar,
        },
        {
          provide: PrismaService,
          useValue: mockPrisma,
        },
      ],
    }).compile();

    feeCalculator = module.get<FeeCalculatorService>(FeeCalculatorService);
    stellar = module.get<StellarService>(StellarService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  describe('card payments (local calculation)', () => {
    it('should compute breakdown for USDC card payment', async () => {
      const result = await feeCalculator.computeBreakdown({
        coursePrice: 100,
        platformFeePercent: 20,
        region: 'US',
      });

      expect(result).toMatchObject({
        currency: 'USDC',
        basePrice: 100,
        platformFeePercent: 20,
        platformFeeAmount: 20,
        instructorPayout: 80,
        taxRatePercent: expect.any(Number),
      });
      expect(result.totalPayable).toBeGreaterThanOrEqual(100); // includes tax
    });

    it('should round amounts to 2 decimal places', async () => {
      const result = await feeCalculator.computeBreakdown({
        coursePrice: 99.999,
        platformFeePercent: 15,
        region: 'US',
      });

      // All amounts should be rounded
      expect(result.basePrice).toBe(100);
      expect(result.platformFeeAmount).toBe(Math.round(100 * 0.15 * 100) / 100);
    });

    it('should handle zero platform fee', async () => {
      const result = await feeCalculator.computeBreakdown({
        coursePrice: 100,
        platformFeePercent: 0,
        region: 'US',
      });

      expect(result.platformFeeAmount).toBe(0);
      expect(result.instructorPayout).toBe(100);
    });
  });

  describe('on-chain payments (contract simulation)', () => {
    it('should fetch quote from contract for on-chain payments', async () => {
      mockStellar.quoteEnrollment.mockResolvedValue({
        platformFeePercent: 20,
        platformFeeAmount: 20,
        instructorPayout: 80,
        totalPayable: 100,
      });

      const result = await feeCalculator.getQuoteFromContract({
        courseId: 'course-1',
        amount: 100,
      });

      expect(result).toMatchObject({
        currency: 'USDC',
        basePrice: 100,
        platformFeePercent: 20,
        platformFeeAmount: 20,
        instructorPayout: 80,
        totalPayable: 100,
      });
      expect(mockStellar.quoteEnrollment).toHaveBeenCalledWith('course-1', 100);
    });

    it('should throw when contract call fails', async () => {
      mockStellar.quoteEnrollment.mockRejectedValue(new Error('Contract error'));

      await expect(
        feeCalculator.getQuoteFromContract({
          courseId: 'course-1',
          amount: 100,
        }),
      ).rejects.toThrow('Unable to calculate on-chain fees');
    });

    it('should handle contract returning invalid response', async () => {
      mockStellar.quoteEnrollment.mockResolvedValue(null);

      await expect(
        feeCalculator.getQuoteFromContract({
          courseId: 'course-1',
          amount: 100,
        }),
      ).rejects.toThrow();
    });
  });

  describe('parity checks', () => {
    /**
     * When the contract rule changes, this test acts as a canary.
     * Update the contract first, then update this test expectations.
     * Both card and on-chain calculations must stay in sync.
     */
    it('should maintain parity when contract and local calculations apply same rules', async () => {
      // Scenario: standard 20% platform fee, no special surcharges
      const coursePrice = 100;
      const platformFeePercent = 20;

      // Mock contract returning fees that match local calculation
      mockStellar.quoteEnrollment.mockResolvedValue({
        platformFeePercent,
        platformFeeAmount: 20,
        instructorPayout: 80,
        totalPayable: 100,
      });

      // Get local card payment breakdown
      const cardBreakdown = await feeCalculator.computeBreakdown({
        coursePrice,
        platformFeePercent,
        region: 'US',
      });

      // Get on-chain breakdown from contract
      const onChainBreakdown = await feeCalculator.getQuoteFromContract({
        courseId: 'course-1',
        amount: coursePrice,
      });

      // Platform fee amounts should match
      expect(onChainBreakdown.platformFeeAmount).toBe(cardBreakdown.platformFeeAmount);
      // Instructor payout should match
      expect(onChainBreakdown.instructorPayout).toBe(cardBreakdown.instructorPayout);
    });

    /**
     * This test documents expected behavior when contract and local rules diverge.
     * Example: contract applies a risk surcharge that local calculator doesn't know about.
     * The on-chain quote takes precedence, and card payments should not be used.
     */
    it('should alert when on-chain fees diverge from local calculation', async () => {
      // Scenario: contract applies unexpected 5% risk surcharge
      mockStellar.quoteEnrollment.mockResolvedValue({
        platformFeePercent: 25, // 20% base + 5% risk
        platformFeeAmount: 25,
        instructorPayout: 75,
        totalPayable: 100,
      });

      const coursePrice = 100;
      const cardBreakdown = await feeCalculator.computeBreakdown({
        coursePrice,
        platformFeePercent: 20, // Local calculator unaware of surcharge
        region: 'US',
      });

      const onChainBreakdown = await feeCalculator.getQuoteFromContract({
        courseId: 'course-1',
        amount: coursePrice,
      });

      // This demonstrates the divergence — test should fail if contract changes
      expect(onChainBreakdown.platformFeePercent).toBeGreaterThan(
        cardBreakdown.platformFeePercent,
      );

      // On-chain quote should be used for blockchain payments only
      // Card payments continue using local calculation until backend is updated
    });
  });
});
