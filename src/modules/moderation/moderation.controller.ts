import {
  Controller, Post, Get, Patch, Body, Param, Query, UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { ModerationService } from './moderation.service';
import { CreateFlagDto } from './dto/create-flag.dto';
import { ResolveFlagDto } from './dto/resolve-flag.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ReportStatus, ReportTargetType, ReportCategory, UserRole } from '@prisma/client';
import { QueryModerationDto } from './dto/query-moderation.dto';

@ApiTags('moderation (admin dashboard)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('moderation')
export class ModerationController {
  constructor(private readonly moderationService: ModerationService) {}

  @Post('flags')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Flag content for moderation review' })
  createFlag(
    @CurrentUser('id') reporterId: string,
    @Body() dto: CreateFlagDto,
  ) {
    return this.moderationService.createFlag(reporterId, dto);
  }

  @Get('dashboard')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Moderation dashboard queue (admin only)' })
  getDashboardListing(@Query() query: QueryModerationDto) {
    return this.moderationService.getDashboardListing({
      status: query.status,
      targetType: query.targetType,
      category: query.category,
      page: query.page,
      limit: query.limit,
    });
  }

  @Patch('flags/:id/resolve')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update flag resolution status (admin only)' })
  resolveFlag(
    @Param('id') flagId: string,
    @CurrentUser('id') adminId: string,
    @Body() dto: ResolveFlagDto,
  ) {
    return this.moderationService.resolveFlag(flagId, adminId, dto);
  }

  @Get('flags/mine')
  @ApiOperation({ summary: 'List flags submitted by the current user' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getMyFlags(
    @CurrentUser('id') reporterId: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.moderationService.getMyFlags(reporterId, {
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('flags/mine/:id')
  @ApiOperation({ summary: 'Get a single flag submitted by the current user' })
  getMyFlagById(
    @CurrentUser('id') reporterId: string,
    @Param('id') flagId: string,
  ) {
    return this.moderationService.getMyFlagById(reporterId, flagId);
  }

  @Get('dashboard/top-targets')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Most flagged targets (admin only)' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  getTopTargets(@Query('limit') limit?: number) {
    return this.moderationService.getTopTargets(limit ? Number(limit) : undefined);
  }

  @Get('dashboard/target/:targetType/:targetId/count')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Count flags for a specific target (admin only)' })
  getTargetFlagCount(
    @Param('targetType') targetType: ReportTargetType,
    @Param('targetId') targetId: string,
  ) {
    return this.moderationService.getTargetFlagCount(targetType, targetId);
  }

  @Get('dashboard/:id')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Get a single flag by id (admin only)' })
  getFlagById(@Param('id') flagId: string) {
    return this.moderationService.getFlagById(flagId);
  }

  @Patch('dashboard/:id/status')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update flag status (admin only)' })
  updateFlagStatus(
    @Param('id') flagId: string,
    @CurrentUser('id') adminId: string,
    @Body() dto: ResolveFlagDto,
  ) {
    return this.moderationService.updateFlagStatus(flagId, adminId, dto);
  }
}
