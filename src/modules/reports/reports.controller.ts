// reports.controller.ts
import {
  Controller, Get, Post, Patch, Body, Param,
  Query, UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery, ApiParam } from '@nestjs/swagger';
import { ReportsService } from './reports.service';
import { CreateReportDto } from './dto/create-report.dto';
import { UpdateReportStatusDto } from './dto/update-report-status.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ReportTargetType, ReportStatus, UserRole } from '@prisma/client';
import { QueryMyReportsDto, QueryAdminReportsDto } from './dto/query-reports.dto';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';

/**
 * @deprecated The legacy abuse-report endpoints on this controller have been
 * consolidated into the single moderation workflow (#459, regression of #171).
 * All reporting and resolution now happens through `/moderation/flags`.
 *
 * The routes below are kept only as redirects so existing clients receive a
 * clear pointer to the new location instead of a bare 404.
 */
@ApiTags('reports (deprecated - use /moderation/flags)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('reports')
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  private static readonly MODERATION_BASE = '/moderation/flags';

  private redirectToModeration(legacyPath: string, targetPath = ReportsController.MODERATION_BASE) {
    return {
      deprecated: true,
      message: `This endpoint (${legacyPath}) has been removed. Use ${targetPath} instead.`,
      redirectTo: targetPath,
    };
  }

  // ----------------------------------------------------------
  // DEPRECATED REPORTER ROUTES (redirect to /moderation/flags)
  // ----------------------------------------------------------

  @Post()
  @HttpCode(HttpStatus.GONE)
  @ApiOperation({ summary: '[DEPRECATED] Use POST /moderation/flags' })
  create(@CurrentUser('id') reporterId: string, @Body() dto: CreateReportDto) {
    return this.redirectToModeration('POST /reports');
  }

  @Get('mine')
  @ApiOperation({ summary: '[DEPRECATED] Use GET /moderation/flags/mine' })
  findMine(
    @CurrentUser('id') reporterId: string,
    @Query() query: QueryMyReportsDto,
  ) {
    return this.redirectToModeration('GET /reports/mine', `${ReportsController.MODERATION_BASE}/mine`);
  }

  @Get('mine/:id')
  @ApiOperation({ summary: '[DEPRECATED] Use GET /moderation/flags/mine/:id' })
  findOneMine(@Param('id') id: string, @CurrentUser('id') reporterId: string) {
    return this.redirectToModeration(
      `GET /reports/mine/${id}`,
      `${ReportsController.MODERATION_BASE}/mine/${id}`,
    );
  }

  // ----------------------------------------------------------
  // DEPRECATED ADMIN ROUTES (redirect to /moderation/flags)
  // ----------------------------------------------------------

  @Get('admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: '[DEPRECATED] Use GET /moderation/flags' })
  adminFindAll(@Query() query: QueryAdminReportsDto) {
    return this.redirectToModeration('GET /reports/admin');
  }

  @Get('admin/top-targets')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: '[DEPRECATED] Use GET /moderation/flags/top-targets' })
  adminTopTargets(@Query() pagination: PaginationQueryDto) {
    return this.redirectToModeration(
      'GET /reports/admin/top-targets',
      `${ReportsController.MODERATION_BASE}/top-targets`,
    );
  }

  @Get('admin/target/:targetType/:targetId/count')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: '[DEPRECATED] Use GET /moderation/flags/target/:targetType/:targetId/count' })
  @ApiParam({ name: 'targetType', enum: ReportTargetType })
  adminTargetCount(
    @Param('targetType') targetType: ReportTargetType,
    @Param('targetId') targetId: string,
  ) {
    return this.redirectToModeration(
      `GET /reports/admin/target/${targetType}/${targetId}/count`,
      `${ReportsController.MODERATION_BASE}/target/${targetType}/${targetId}/count`,
    );
  }

  @Get('admin/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: '[DEPRECATED] Use GET /moderation/flags/:id' })
  adminFindOne(@Param('id') id: string) {
    return this.redirectToModeration(
      `GET /reports/admin/${id}`,
      `${ReportsController.MODERATION_BASE}/${id}`,
    );
  }

  @Patch('admin/:id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: '[DEPRECATED] Use PATCH /moderation/flags/:id/status' })
  adminUpdateStatus(
    @Param('id') id: string,
    @CurrentUser('id') adminId: string,
    @Body() dto: UpdateReportStatusDto,
  ) {
    return this.redirectToModeration(
      `PATCH /reports/admin/${id}/status`,
      `${ReportsController.MODERATION_BASE}/${id}/status`,
    );
  }
}
