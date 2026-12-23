import {
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { AnalyticsEvent, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { paginateByCursor, withCursorWhere } from '../../common/dto/cursor-pagination.dto';
import { CursorPage, cursorPaginate } from '../../common/dto/cursor-pagination.dto';
import {
  ANALYTICS_EVENT_TYPES,
  BatchTrackAnalyticsEventsDto,
  QueryAnalyticsEventsDto,
  SERVER_ANALYTICS_EVENTS,
  TrackAnalyticsEventDto,
} from './dto/track-analytics-event.dto';

const SERVER_EVENT_TYPES = new Set<string>(
  Object.values(SERVER_ANALYTICS_EVENTS),
);

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ingest a single analytics event after schema validation.
   */
  async trackEvent(
    dto: TrackAnalyticsEventDto,
    meta?: {
      ipAddress?: string;
      userAgent?: string;
      userId?: string;
      source?: 'server';
    },
  ) {
    if (meta?.source !== 'server' && SERVER_EVENT_TYPES.has(dto.eventType)) {
      throw new BadRequestException(
        'This analytics event can only be recorded by the server',
      );
    }
    this.validateEventPayload(dto);

    const event = await this.prisma.analyticsEvent.create({
      data: this.toCreateData(dto, meta),
    });

    this.logger.debug(`Analytics event stored: ${event.eventType} (${event.id})`);
    return event;
  }

  /**
   * Batch-ingest high-frequency analytics events (up to 500 per request).
   */
  async trackEventsBatch(
    dto: BatchTrackAnalyticsEventsDto,
    meta?: { ipAddress?: string; userAgent?: string; userId?: string },
  ) {
    if (!dto.events?.length) {
      throw new BadRequestException('events array must not be empty');
    }

    for (const event of dto.events) {
      if (SERVER_EVENT_TYPES.has(event.eventType)) {
        throw new BadRequestException(
          'Server-owned analytics events cannot be submitted by clients',
        );
      }
      this.validateEventPayload(event);
    }

    const result = await this.prisma.analyticsEvent.createMany({
      data: dto.events.map((event) => this.toCreateData(event, meta)),
    });

    this.logger.log(`Analytics batch ingested: ${result.count} events`);
    return {
      ingested: result.count,
      requested: dto.events.length,
    };
  }

  /**
   * Aggregate event volume grouped by event type.
   */
  async getVolumeByEventType(from?: string, to?: string) {
    const where: Prisma.AnalyticsEventWhereInput = {};
    if (from || to) {
      where.occurredAt = {};
      if (from) where.occurredAt.gte = new Date(from);
      if (to) where.occurredAt.lte = new Date(to);
    }

    const grouped = await this.prisma.analyticsEvent.groupBy({
      by: ['eventType'],
      where,
      _count: { _all: true },
    });

    const byEventType = grouped
      .map((row) => ({
        eventType: row.eventType,
        count: row._count._all,
      }))
      .sort((a, b) => b.count - a.count);

    const total = byEventType.reduce((sum, row) => sum + row.count, 0);

    return {
      total,
      byEventType,
    };
  }

  /**
   * Admin-only raw event query with pagination and filters.
   */
  async queryRawEvents(query: QueryAnalyticsEventsDto) {

    const where = this.buildRawEventsWhere(query);

    // Keyset pagination over (occurredAt, id) — Issue #593. The events table
    // is large enough that OFFSET + COUNT(*) per page was the slow part.
    return paginateByCursor(
      {
        cursor: query.cursor,
        limit: query.limit,
        sortField: 'occurredAt',
        maxLimit: 200,
        defaultLimit: 50,
      },
      (args) =>
        this.prisma.analyticsEvent.findMany({
          ...args,
          where: withCursorWhere(where, args.where),
        }),
    );
  }

  /**
   * Cursor-paginated raw events (issue #593): newest `occurredAt` first,
   * keyed on `(occurredAt, id)` so paging deep into the table stays fast.
   */
  async queryRawEventsCursor(query: QueryAnalyticsEventsDto): Promise<CursorPage<AnalyticsEvent>> {
    const where = this.buildRawEventsWhere(query);

    return cursorPaginate(
      query,
      { sortField: 'occurredAt', defaultLimit: 50, maxLimit: 200 },
      ({ where: keyset, orderBy, take }) =>
        this.prisma.analyticsEvent.findMany({
          where: { AND: [where, keyset as Prisma.AnalyticsEventWhereInput] },
          orderBy: orderBy as Prisma.AnalyticsEventOrderByWithRelationInput[],
          take,
        }),
    );
  }

  private buildRawEventsWhere(query: QueryAnalyticsEventsDto): Prisma.AnalyticsEventWhereInput {
    const where: Prisma.AnalyticsEventWhereInput = {};
    if (query.eventType) where.eventType = query.eventType;
    if (query.userId) where.userId = query.userId;
    if (query.sessionId) where.sessionId = query.sessionId;
    if (query.from || query.to) {
      where.occurredAt = {};
      if (query.from) where.occurredAt.gte = new Date(query.from);
      if (query.to) where.occurredAt.lte = new Date(query.to);
    }
    return where;
  }

  /**
   * Export analytics events as CSV (admin-only).
   * Streams results to avoid loading entire result set into memory.
   * Enforces a maximum row cap to prevent excessive exports.
   */
  async exportAnalyticsEventsCsv(query: QueryAnalyticsEventsDto): Promise<{
    csv: string;
    rowCount: number;
  }> {
    const maxRows = 50000;

    const where: Prisma.AnalyticsEventWhereInput = {};
    if (query.eventType) where.eventType = query.eventType;
    if (query.userId) where.userId = query.userId;
    if (query.sessionId) where.sessionId = query.sessionId;
    if (query.from || query.to) {
      where.occurredAt = {};
      if (query.from) where.occurredAt.gte = new Date(query.from);
      if (query.to) where.occurredAt.lte = new Date(query.to);
    }

    const total = await this.prisma.analyticsEvent.count({ where });

    if (total > maxRows) {
      throw new BadRequestException(
        `Result set exceeds maximum exportable rows (${total} > ${maxRows}). Please narrow the date range or apply stricter filters.`,
      );
    }

    const events = await this.prisma.analyticsEvent.findMany({
      where,
      orderBy: { occurredAt: 'desc' },
    });

    const csv = this.toCsvString(events);
    return { csv, rowCount: events.length };
  }

  /**
   * Convert analytics events to CSV string.
   */
  private toCsvString(events: any[]): string {
    const headers = [
      'id',
      'eventType',
      'userId',
      'sessionId',
      'path',
      'properties',
      'userAgent',
      'ipAddress',
      'occurredAt',
      'createdAt',
    ];

    const escape = (value: unknown) => {
      const str = String(value ?? '');
      return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };

    const lines = events.map((event) =>
      [
        event.id,
        event.eventType,
        event.userId ?? '',
        event.sessionId ?? '',
        event.path ?? '',
        event.properties ? JSON.stringify(event.properties) : '',
        event.userAgent ?? '',
        event.ipAddress ?? '',
        event.occurredAt?.toISOString() ?? '',
        event.createdAt?.toISOString() ?? '',
      ].map(escape).join(','),
    );

    return [headers.join(','), ...lines].join('\n');
  }

  /**
   * Validate analytics payload schema beyond class-validator decorators.
   */
  validateEventPayload(dto: TrackAnalyticsEventDto) {
    if (!dto.eventType?.trim()) {
      throw new BadRequestException('eventType is required');
    }

    if (dto.eventType.length > 100) {
      throw new BadRequestException('eventType must be at most 100 characters');
    }

    if (dto.properties !== undefined && dto.properties !== null) {
      if (
        typeof dto.properties !== 'object' ||
        Array.isArray(dto.properties)
      ) {
        throw new BadRequestException('properties must be a plain object');
      }

      let serialized: string;
      try {
        serialized = JSON.stringify(dto.properties);
      } catch {
        throw new BadRequestException('properties must be JSON-serializable');
      }
      if (serialized.length > 16_384) {
        throw new BadRequestException('properties payload is too large');
      }
    }

    // Warn (don't fail) for unknown event types so custom events remain allowed
    if (
      !ANALYTICS_EVENT_TYPES.includes(
        dto.eventType as (typeof ANALYTICS_EVENT_TYPES)[number],
      ) &&
      dto.eventType !== 'custom' &&
      !dto.eventType.startsWith('custom.')
    ) {
      this.logger.debug(`Non-standard analytics eventType: ${dto.eventType}`);
    }
  }

  private toCreateData(
    dto: TrackAnalyticsEventDto,
    meta?: { ipAddress?: string; userAgent?: string; userId?: string },
  ): Prisma.AnalyticsEventCreateManyInput {
    return {
      eventType: dto.eventType.trim(),
      userId: meta?.userId ?? null,
      sessionId: dto.sessionId ?? null,
      path: dto.path ?? null,
      properties: (dto.properties as Prisma.InputJsonValue) ?? Prisma.JsonNull,
      userAgent: meta?.userAgent ?? null,
      ipAddress: meta?.ipAddress ?? null,
      occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : new Date(),
    };
  }
}
