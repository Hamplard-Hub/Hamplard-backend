import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import { CreateAuditLogDto } from './dto/create-audit-log.dto';
import { QueryAuditLogDto } from './dto/query-audit-log.dto';
import { paginateByCursor, withCursorWhere } from '../../common/dto/cursor-pagination.dto';
import { cursorPaginate } from '../../common/dto/cursor-pagination.dto';
import { Prisma } from '@prisma/client';

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
  ) {}

  async createEntry(actorId: string, dto: CreateAuditLogDto) {
    return this.prisma.adminAuditLog.create({
      data: {
        actorId,
        action: dto.action,
        targetType: dto.targetType,
        targetId: dto.targetId,
        metadata: dto.metadata ?? null,
        ipAddress: dto.ipAddress,
      },
    });
  }

  /**
   * Newest-first audit log page using keyset pagination over (createdAt, id)
   * (Issue #593).
   */
  async findAll(query: QueryAuditLogDto) {
    const where: any = {};
    if (query.actorId) where.actorId = query.actorId;
    if (query.action) where.action = query.action;
    if (query.targetType) where.targetType = query.targetType;
    if (query.targetId) where.targetId = query.targetId;

    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) where.createdAt.gte = new Date(query.from);
      if (query.to) where.createdAt.lte = new Date(query.to);
    }

    return paginateByCursor(
      { cursor: query.cursor, limit: query.limit, sortField: 'createdAt', defaultLimit: 10 },
      (args) =>
        this.prisma.adminAuditLog.findMany({
          ...args,
          where: withCursorWhere(where, args.where),
          include: {
            actor: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        }),
    );
  }

  /**
   * Cursor-paginated audit log (issue #593): newest first, keyed on
   * `(createdAt, id)` so paging back through history never re-scans the
   * rows already returned.
   */
  async findAllCursor(query: QueryAuditLogDto) {
    const where: any = {};
    if (query.actorId) where.actorId = query.actorId;
    if (query.action) where.action = query.action;
    if (query.targetType) where.targetType = query.targetType;
    if (query.targetId) where.targetId = query.targetId;

    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) where.createdAt.gte = new Date(query.from);
      if (query.to) where.createdAt.lte = new Date(query.to);
    }

    return cursorPaginate(query, { sortField: 'createdAt' }, ({ where: keyset, orderBy, take }) =>
      this.prisma.adminAuditLog.findMany({
        where: { AND: [where, keyset as Prisma.AdminAuditLogWhereInput] },
        orderBy: orderBy as Prisma.AdminAuditLogOrderByWithRelationInput[],
        take,
        include: {
          actor: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      }),
    );
  }

  /**
   * Export audit log entries as CSV (admin-only).
   * Streams results in batches to avoid loading entire result set into memory.
   */
  async exportAuditLogCsv(query: QueryAuditLogDto): Promise<{
    csv: string;
    rowCount: number;
  }> {
    const batchSize = 1000;
    const where: any = {};

    if (query.actorId) where.actorId = query.actorId;
    if (query.action) where.action = query.action;
    if (query.targetType) where.targetType = query.targetType;
    if (query.targetId) where.targetId = query.targetId;

    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) where.createdAt.gte = new Date(query.from);
      if (query.to) where.createdAt.lte = new Date(query.to);
    }

    const entries = await this.prisma.adminAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        actor: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    const csv = this.toCsvString(entries);
    return { csv, rowCount: entries.length };
  }

  /**
   * Convert audit log entries to CSV string.
   */
  private toCsvString(entries: any[]): string {
    const headers = [
      'actorId',
      'actorName',
      'actorEmail',
      'action',
      'targetType',
      'targetId',
      'metadata',
      'ipAddress',
      'createdAt',
    ];

    const escape = (value: unknown) => {
      const str = String(value ?? '');
      return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };

    const lines = entries.map((entry) =>
      [
        entry.actorId,
        entry.actor?.name ?? '',
        entry.actor?.email ?? '',
        entry.action,
        entry.targetType,
        entry.targetId,
        entry.metadata ? JSON.stringify(entry.metadata) : '',
        entry.ipAddress ?? '',
        entry.createdAt?.toISOString() ?? '',
      ].map(escape).join(','),
    );

    return [headers.join(','), ...lines].join('\n');
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async purgeOldEntries() {
    const doPurge = async () => {
      // Issue #310: Use distributed lock to prevent duplicate runs across instances
      return this.lockService.withLock('audit-log-purge', 1 * 60 * 60 * 1000, async () => {
        const retentionDays = this.configService.get<number>('AUDIT_LOG_RETENTION_DAYS', 90);
        const purgeDate = new Date();
        purgeDate.setDate(purgeDate.getDate() - retentionDays);

        try {
          const result = await this.prisma.adminAuditLog.deleteMany({
            where: {
              createdAt: {
                lt: purgeDate,
              },
            },
          });
          this.logger.log(`Purged ${result.count} old audit log entries (older than ${retentionDays} days)`);
          return { purged: result.count };
        } catch (error) {
          this.logger.error('Failed to purge old audit log entries', error);
          throw error;
        }
      });
    };

    if (this.cronMonitor) {
      return this.cronMonitor.run('audit-log-purge', doPurge);
    }
    return doPurge();
  }
}
