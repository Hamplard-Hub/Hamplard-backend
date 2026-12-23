import {
  Controller, Delete, Get, Post, Body, Param, UseGuards, HttpCode, HttpStatus, Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { EnrollmentsService } from './enrollments.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { AdminSearchEnrollmentsDto } from './dto/admin-search-enrollments.dto';
import { CreateEnrollmentDto } from './dto/create-enrollment.dto';

@ApiTags('enrollments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('enrollments')
export class EnrollmentsController {
  constructor(private readonly enrollmentsService: EnrollmentsService) {}

  /**
   * POST /api/v1/enrollments
   * Called by the frontend after the student's enroll() tx is confirmed on-chain.
   *
   * Issue #403: amountPaid is no longer accepted from the request body.
   * It is verified from the on-chain transaction instead.
   *
   * Issue #333: quoteId (from POST /checkout/quote) is required; the on-chain
   * amount must match the quote total.
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register on-chain enrollment in the DB (requires a checkout quote)' })
  create(
    @CurrentUser('id') studentId: string,
    @Body() body: CreateEnrollmentDto,
  ) {
    return this.enrollmentsService.create(
      studentId, body.courseId, body.txHash, body.quoteId,
    );
  }

  @Get('my')
  @ApiOperation({ summary: 'Get all courses the authenticated student is enrolled in' })
  findMy(
    @CurrentUser('id') studentId: string,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.enrollmentsService.findByStudent(studentId, pagination.page, pagination.limit);
  }

  @Get('continue')
  @ApiOperation({ summary: 'Get recently active courses with next incomplete lesson (Issue #490)' })
  getContinueLearning(@CurrentUser('id') studentId: string) {
    return this.enrollmentsService.getContinueLearning(studentId);
  }

  @Get('admin')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Search enrollments by student, course, txHash, or status (Admin only)' })
  searchAdmin(@Query() query: AdminSearchEnrollmentsDto) {
    return this.enrollmentsService.searchAdmin(query);
  }

  @Get(':courseId')
  @ApiOperation({ summary: 'Get enrollment detail including progress for a specific course' })
  findOne(
    @CurrentUser('id') studentId: string,
    @Param('courseId') courseId: string,
  ) {
    return this.enrollmentsService.findOne(studentId, courseId);
  }

  @Delete(':courseId')
  @ApiOperation({
    summary: 'Leave a free course',
    description:
      'Deletes the enrollment and its lesson progress. Returns 409 for a paid enrollment ' +
      '(request a refund with POST /refunds) and for a completed course.',
  })
  unenroll(
    @CurrentUser('id') studentId: string,
    @Param('courseId') courseId: string,
  ) {
    return this.enrollmentsService.unenroll(studentId, courseId);
  }

  @Get(':courseId/check')
  @ApiOperation({ summary: 'Check if the authenticated user is enrolled in a course' })
  isEnrolled(
    @CurrentUser('id') studentId: string,
    @Param('courseId') courseId: string,
  ) {
    return this.enrollmentsService.isEnrolled(studentId, courseId);
  }

  /**
   * GET /api/v1/enrollments/:courseId/check-prerequisites
   * Structured per-prerequisite feedback — satisfied vs missing.
   */
  @Get(':courseId/check-prerequisites')
  @ApiOperation({
    summary: 'Check whether prerequisites for a course are met by the current user',
    description:
      'Returns eligible=true/false plus the missing prerequisite courses, so the ' +
      'frontend can explain an enrollment rejection before submitting a tx.',
  })
  checkPrerequisites(
    @CurrentUser('id') studentId: string,
    @Param('courseId') courseId: string,
  ) {
    return this.enrollmentsService.checkPrerequisites(studentId, courseId);
  }

  // ============================================================
  // GIFT CODES (issue #493)
  // ============================================================

  @Post('gift')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a gift code for a course',
    description: 'Caller pays on-chain, recipient receives code (via email/phone)',
  })
  createGiftCode(
    @CurrentUser('id') senderId: string,
    @Body() body: { courseId: string; recipientEmail?: string; recipientPhone?: string; amountPaid?: number },
  ) {
    return this.enrollmentsService.createGiftCode(
      senderId,
      body.courseId,
      body.recipientEmail,
      body.recipientPhone,
      body.amountPaid ?? 0,
    );
  }

  @Post('gift/redeem')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Redeem a gift code to enroll in the gifted course',
    description: 'No payment required. Creates enrollment for the gift recipient.',
  })
  redeemGiftCode(
    @CurrentUser('id') studentId: string,
    @Body() body: { code: string },
  ) {
    return this.enrollmentsService.redeemGiftCode(studentId, body.code);
  }
}
