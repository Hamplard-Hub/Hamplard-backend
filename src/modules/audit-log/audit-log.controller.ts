import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { AuditLogService } from './audit-log.service';
import { QueryAuditLogDto } from './dto/query-audit-log.dto';
import { ApiCursorPaginatedResponse, isCursorRequest } from '../../common/dto/cursor-pagination.dto';

@ApiTags('audit-log')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('audit-log')
export class AuditLogController {
  constructor(private readonly auditLogService: AuditLogService) {}

  @Get()
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Get paginated and filtered admin audit logs',
    description:
      'Send `cursor` (empty for the first page) for cursor pagination: returns `{ items, nextCursor }` ' +
      '(limit 1-100, default 20). Without `cursor`, the legacy page/limit response is returned.',
  })
  @ApiCursorPaginatedResponse()
  findAll(@Query() query: QueryAuditLogDto) {
    if (isCursorRequest(query)) {
      return this.auditLogService.findAllCursor(query);
    }
    return this.auditLogService.findAll(query);
  }

  @Get('export')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Export admin audit logs as CSV' })
  async exportCsv(@Query() query: QueryAuditLogDto) {
    const { csv, rowCount } = await this.auditLogService.exportAuditLogCsv(query);
    return {
      csv,
      rowCount,
    };
  }
}
