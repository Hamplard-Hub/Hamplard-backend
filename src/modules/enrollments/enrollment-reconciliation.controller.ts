/**
 * Issue #599 — Admin endpoints for the enrollment reconciliation job.
 *
 *  GET  /admin/reconciliation/latest   — latest stored mismatch report
 *  POST /admin/reconciliation/run      — trigger an on-demand reconciliation run
 */

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { EnrollmentReconciliationService } from './enrollment-reconciliation.service';
import { TriggerReconciliationDto } from './dto/trigger-reconciliation.dto';

@ApiTags('admin-reconciliation')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('admin/reconciliation')
export class EnrollmentReconciliationController {
  constructor(
    private readonly reconciliation: EnrollmentReconciliationService,
  ) {}

  @Get('latest')
  @ApiOperation({
    summary: 'Latest enrollment reconciliation report',
    description:
      'Returns the most recent reconciliation run result, showing which courses have ' +
      'a mismatch between on-chain total_enrollments and the database enrollment count.',
  })
  getLatest() {
    return this.reconciliation.getLatestReport();
  }

  @Post('run')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Trigger an on-demand reconciliation run',
    description:
      'Runs the enrollment reconciliation immediately.  Optionally scoped to a list of ' +
      'course IDs; without courseIds it checks all recently active courses (up to 200).',
  })
  triggerRun(@Body() body: TriggerReconciliationDto) {
    return this.reconciliation.reconcile(
      body.courseIds?.length ? { courseIds: body.courseIds } : {},
    );
  }
}
