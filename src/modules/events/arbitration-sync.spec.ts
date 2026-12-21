import { PrismaService } from '../../common/prisma/prisma.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CoursesService } from '../courses/courses.service';
import { DisputeStatus } from '@prisma/client';
import { xdr, Address, Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { EventsService } from './events.service';

/**
 * Issue #634 — on-chain arbitration sync (dispute_escalated /
 * arbitration_resolved).
 *
 * The contract is the source of truth: the escalation carries the case id in
 * topic[2], the resolution carries only the (caller, course_id) case key, and
 * both handlers must be idempotent under event replay.
 */
describe('EventsService — arbitration sync (issue #634)', () => {
  let service: EventsService;

  const studentAddress = Keypair.random().publicKey();
  const adminAddress = Keypair.random().publicKey();

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    enrollment: { findUnique: jest.fn() },
    dispute: {
      upsert: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    chainEvent: { create: jest.fn(), update: jest.fn() },
  };
  const mockStellar = {};
  const mockNotifications = { notifyUser: jest.fn() };
  const mockCourses = { invalidateCourseCapacity: jest.fn() };

  const buildScheduler = () => ({
    doesExist: jest.fn(() => false),
    addInterval: jest.fn(),
    deleteInterval: jest.fn(),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new EventsService(
      mockPrisma as unknown as PrismaService,
      mockStellar as unknown as StellarService,
      mockNotifications as unknown as NotificationsService,
      mockCourses as unknown as CoursesService,
      { get: jest.fn() } as any,
      buildScheduler() as any,
    );
    mockPrisma.chainEvent.create.mockResolvedValue({ id: 'event-1' });
    mockPrisma.chainEvent.update.mockResolvedValue({});
  });

  // -------------------------------------------------------
  // Topic/data mapping — the contract's actual publish() shape
  // -------------------------------------------------------

  describe('payload mapping', () => {
    it('reads dispute_escalated case id from topic[2] and the data tuple', () => {
      const payload = (service as any).buildEventPayload(
        'dispute_escalated',
        [studentAddress, 'COURSE-1', 1_000_000n],
        ['dispute_escalated', 'COURSE-1', 'COURSE-1-arb-3'],
      );
      expect(payload).toEqual({
        caseId: 'COURSE-1-arb-3',
        courseId: 'COURSE-1',
        caller: studentAddress,
        feePaid: 1_000_000n,
      });
    });

    it('maps arbitration_resolved data to caller/courseId/forStudent/admin', () => {
      const payload = (service as any).buildEventPayload(
        'arbitration_resolved',
        [studentAddress, 'COURSE-1', true, adminAddress],
        ['arbitration_resolved', 'COURSE-1'],
      );
      expect(payload).toEqual({
        caller: studentAddress,
        courseId: 'COURSE-1',
        forStudent: true,
        admin: adminAddress,
      });
    });
  });

  // -------------------------------------------------------
  // dispute_escalated
  // -------------------------------------------------------

  describe('handleDisputeEscalated', () => {
    const escalation = {
      caseId: 'COURSE-1-arb-1',
      courseId: 'COURSE-1',
      caller: studentAddress,
      feePaid: 2_000_000n,
    };

    it('upserts the dispute with the on-chain case id and links the enrollment', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.enrollment.findUnique.mockResolvedValue({ id: 'enr-1' });
      mockPrisma.dispute.upsert.mockResolvedValue({ id: 'dispute-1' });

      await (service as any).handleDisputeEscalated(escalation);

      expect(mockPrisma.dispute.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { onChainCaseId: 'COURSE-1-arb-1' },
          create: expect.objectContaining({
            filedById: 'user-1',
            referenceType: 'ENROLLMENT',
            referenceId: 'enr-1',
            status: 'OPEN',
            onChainCaseId: 'COURSE-1-arb-1',
            onChainCourseId: 'COURSE-1',
            onChainCaller: studentAddress,
          }),
          // Replay must not modify the original record.
          update: {},
        }),
      );
    });

    it('falls back to a PAYMENT reference when the caller has no enrollment', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
      mockPrisma.enrollment.findUnique.mockResolvedValue(null);
      mockPrisma.dispute.upsert.mockResolvedValue({ id: 'dispute-1' });

      await (service as any).handleDisputeEscalated(escalation);

      expect(mockPrisma.dispute.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            referenceType: 'PAYMENT',
            referenceId: 'COURSE-1-arb-1',
          }),
        }),
      );
    });

    it('throws when the escalator address has no backend user (retry, never drop)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect((service as any).handleDisputeEscalated(escalation)).rejects.toThrow(
        /no backend user/,
      );
      expect(mockPrisma.dispute.upsert).not.toHaveBeenCalled();
    });

    it('throws on a malformed payload so the event dead-letters visibly', async () => {
      await expect(
        (service as any).handleDisputeEscalated({ courseId: 'COURSE-1' }),
      ).rejects.toThrow(/missing required fields/);
    });
  });

  // -------------------------------------------------------
  // arbitration_resolved
  // -------------------------------------------------------

  describe('handleArbitrationResolved', () => {
    const resolution = {
      caller: studentAddress,
      courseId: 'COURSE-1',
      forStudent: true,
      admin: adminAddress,
    };
    const openDispute = {
      id: 'dispute-1',
      status: DisputeStatus.OPEN,
      onChainCaseId: 'COURSE-1-arb-1',
      onChainCourseId: 'COURSE-1',
      onChainCaller: studentAddress,
    };

    it('resolves for the student when forStudent=true', async () => {
      mockPrisma.dispute.findFirst.mockResolvedValue(openDispute);
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'admin-1' });
      mockPrisma.dispute.updateMany.mockResolvedValue({ count: 1 });

      await (service as any).handleArbitrationResolved(resolution);

      expect(mockPrisma.dispute.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { onChainCourseId: 'COURSE-1', onChainCaller: studentAddress },
        }),
      );
      expect(mockPrisma.dispute.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'dispute-1',
            status: { in: [DisputeStatus.OPEN, DisputeStatus.UNDER_REVIEW] },
          },
          data: expect.objectContaining({
            status: DisputeStatus.RESOLVED,
            resolvedById: 'admin-1',
          }),
        }),
      );
    });

    it('rejects when resolved for the instructor (forStudent=false)', async () => {
      mockPrisma.dispute.findFirst.mockResolvedValue(openDispute);
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'admin-1' });
      mockPrisma.dispute.updateMany.mockResolvedValue({ count: 1 });

      await (service as any).handleArbitrationResolved({
        ...resolution,
        forStudent: false,
      });

      expect(mockPrisma.dispute.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: DisputeStatus.REJECTED }),
        }),
      );
    });

    it('throws when the escalation is not indexed yet (out-of-order delivery → retry)', async () => {
      mockPrisma.dispute.findFirst.mockResolvedValue(null);

      await expect((service as any).handleArbitrationResolved(resolution)).rejects.toThrow(
        /deferring until the escalation event is processed/,
      );
      expect(mockPrisma.dispute.updateMany).not.toHaveBeenCalled();
    });

    it('is a no-op on an already-terminal dispute (idempotent replay)', async () => {
      mockPrisma.dispute.findFirst.mockResolvedValue({
        ...openDispute,
        status: DisputeStatus.REJECTED,
      });

      await (service as any).handleArbitrationResolved(resolution);

      expect(mockPrisma.dispute.updateMany).not.toHaveBeenCalled();
    });

    it('tolerates an unmapped admin address (resolvedById stays null)', async () => {
      mockPrisma.dispute.findFirst.mockResolvedValue(openDispute);
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.dispute.updateMany.mockResolvedValue({ count: 1 });

      await (service as any).handleArbitrationResolved(resolution);

      expect(mockPrisma.dispute.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ resolvedById: null }),
        }),
      );
    });
  });

  // -------------------------------------------------------
  // End-to-end dispatch through processEvent (topics included)
  // -------------------------------------------------------

  describe('processEvent dispatch', () => {
    it('persists the merged payload and dispatches dispute_escalated', async () => {
      const rows: any[] = [];
      mockPrisma.chainEvent.create.mockImplementation(({ data }: any) => {
        rows.push(data);
        return Promise.resolve({ id: `row-${rows.length}` });
      });
      const handler = jest
        .spyOn(service as any, 'handleDisputeEscalated')
        .mockResolvedValue(undefined);

      await (service as any).processEvent({
        ledger: 500,
        txHash: 'tx-1',
        topic: [
          xdr.ScVal.scvSymbol('dispute_escalated'),
          xdr.ScVal.scvString('COURSE-1'),
          xdr.ScVal.scvString('COURSE-1-arb-7'),
        ],
        value: xdr.ScVal.scvVec([
          new Address(studentAddress).toScVal(),
          xdr.ScVal.scvString('COURSE-1'),
          nativeToScVal(5_000_000n, { type: 'i128' }),
        ]),
      });

      expect(handler).toHaveBeenCalledWith({
        caseId: 'COURSE-1-arb-7',
        courseId: 'COURSE-1',
        caller: studentAddress,
        feePaid: '5000000', // normalizePayload stringifies BigInts
      });
      expect(rows[0].payload).toEqual(expect.objectContaining({ caseId: 'COURSE-1-arb-7' }));
      expect(mockPrisma.chainEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ processed: true }),
        }),
      );
    });
  });
});
