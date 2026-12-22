import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AnalyticsService } from './analytics.service';

describe('AnalyticsService', () => {
  let service: AnalyticsService;

  const mockPrisma = {
    analyticsEvent: {
      create: jest.fn(),
      createMany: jest.fn(),
      groupBy: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get(AnalyticsService);
    jest.clearAllMocks();
  });

  describe('trackEvent()', () => {
    it('ingests a valid analytics event', async () => {
      mockPrisma.analyticsEvent.create.mockResolvedValue({
        id: 'evt-1',
        eventType: 'page_view',
        path: '/courses',
      });

      const result = await service.trackEvent(
        { eventType: 'page_view', path: '/courses' },
        { userId: 'user-1', ipAddress: '127.0.0.1' },
      );

      expect(result.id).toBe('evt-1');
      expect(mockPrisma.analyticsEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventType: 'page_view',
          path: '/courses',
          userId: 'user-1',
          ipAddress: '127.0.0.1',
        }),
      });
    });

    it('rejects empty eventType', async () => {
      await expect(
        service.trackEvent({ eventType: '   ' } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('prevents clients from spoofing server-owned events but accepts server tracking', async () => {
      await expect(
        service.trackEvent({ eventType: 'enrollment_created' }),
      ).rejects.toThrow(BadRequestException);

      mockPrisma.analyticsEvent.create.mockResolvedValue({
        id: 'evt-server',
        eventType: 'enrollment_created',
      });
      await expect(
        service.trackEvent(
          { eventType: 'enrollment_created' },
          { userId: 'student-1', source: 'server' },
        ),
      ).resolves.toMatchObject({ eventType: 'enrollment_created' });
    });

    it('rejects server-owned events from client batch submissions', async () => {
      await expect(
        service.trackEventsBatch({
          events: [{ eventType: 'course_completed' }],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrisma.analyticsEvent.createMany).not.toHaveBeenCalled();
    });

    it('attributes events to the authenticated meta userId, not a client-supplied id', async () => {
      mockPrisma.analyticsEvent.create.mockResolvedValue({
        id: 'evt-2',
        eventType: 'click',
      });

      await service.trackEvent(
        { eventType: 'click', userId: 'other-user' } as any,
        { userId: 'auth-user', userAgent: 'Jest-Agent/1.0' },
      );

      expect(mockPrisma.analyticsEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'auth-user',
          userAgent: 'Jest-Agent/1.0',
        }),
      });
      expect(mockPrisma.analyticsEvent.create.mock.calls[0][0].data.userId).not.toBe(
        'other-user',
      );
    });

    it('stores user-agent from request meta rather than the event body', async () => {
      mockPrisma.analyticsEvent.create.mockResolvedValue({
        id: 'evt-3',
        eventType: 'page_view',
      });

      await service.trackEvent(
        { eventType: 'page_view', userAgent: 'spoofed-client' } as any,
        { userId: 'auth-user', userAgent: 'Mozilla/5.0 (real)' },
      );

      expect(mockPrisma.analyticsEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userAgent: 'Mozilla/5.0 (real)',
        }),
      });
    });

    it('rejects non-object properties', async () => {
      await expect(
        service.trackEvent({
          eventType: 'click',
          properties: ['bad'] as any,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('trackEventsBatch()', () => {
    it('batch-ingests high-frequency events', async () => {
      mockPrisma.analyticsEvent.createMany.mockResolvedValue({ count: 3 });

      const result = await service.trackEventsBatch({
        events: [
          { eventType: 'click', path: '/a' },
          { eventType: 'click', path: '/b' },
          { eventType: 'page_view', path: '/c' },
        ],
      });

      expect(result).toEqual({ ingested: 3, requested: 3 });
      expect(mockPrisma.analyticsEvent.createMany).toHaveBeenCalledTimes(1);
    });

    it('rejects empty batches', async () => {
      await expect(
        service.trackEventsBatch({ events: [] }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getVolumeByEventType()', () => {
    it('returns volume metrics per event type', async () => {
      mockPrisma.analyticsEvent.groupBy.mockResolvedValue([
        { eventType: 'page_view', _count: { _all: 10 } },
        { eventType: 'click', _count: { _all: 4 } },
      ]);

      const result = await service.getVolumeByEventType();
      expect(result.total).toBe(14);
      expect(result.byEventType).toEqual([
        { eventType: 'page_view', count: 10 },
        { eventType: 'click', count: 4 },
      ]);
    });
  });

  describe('queryRawEvents()', () => {
    it('returns a cursor page of raw events for admins', async () => {
      mockPrisma.analyticsEvent.findMany.mockResolvedValue([
        { id: 'evt-1', eventType: 'page_view', occurredAt: new Date() },
      ]);

      const result = await service.queryRawEvents({
        eventType: 'page_view',
        limit: 10,
      });

      expect(mockPrisma.analyticsEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { eventType: 'page_view' },
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          take: 11,
        }),
      );
      expect(result.items).toHaveLength(1);
      expect(result.nextCursor).toBeNull();
    });

    it('returns a nextCursor when more events exist', async () => {
      const rows = Array.from({ length: 3 }, (_, i) => ({
        id: `evt-${i}`,
        eventType: 'click',
        occurredAt: new Date(Date.UTC(2026, 0, 3 - i)),
      }));
      mockPrisma.analyticsEvent.findMany.mockResolvedValue(rows);

      const result = await service.queryRawEvents({ limit: 2 });

      expect(result.items.map((e) => e.id)).toEqual(['evt-0', 'evt-1']);
      expect(result.nextCursor).toEqual(expect.any(String));
    });
  });

  describe('validateEventPayload()', () => {
    it('allows known and custom event types', () => {
      expect(() =>
        service.validateEventPayload({ eventType: 'page_view' }),
      ).not.toThrow();
      expect(() =>
        service.validateEventPayload({ eventType: 'custom.widget_open' }),
      ).not.toThrow();
    });

    it('rejects oversized properties payloads', () => {
      const huge = { blob: 'x'.repeat(20_000) };
      expect(() =>
        service.validateEventPayload({
          eventType: 'click',
          properties: huge,
        }),
      ).toThrow(BadRequestException);
    });
  });
});
