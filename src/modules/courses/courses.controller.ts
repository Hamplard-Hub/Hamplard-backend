import {
  Controller, Get, Post, Put, Patch, Delete, Body, Param,
  Query, UseGuards, UseInterceptors, HttpCode, HttpStatus, Ip,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CoursesService, CourseActor } from './courses.service';
import { AnnouncementsService } from './announcements.service';
import { CreateCourseDto } from './dto/create-course.dto';
import { UpdateCourseDto } from './dto/update-course.dto';
import { SetPrerequisitesDto } from './dto/set-prerequisites.dto';
import { SubmitCourseDto } from './dto/submit-course.dto';
import { CreateAnnouncementDto } from './dto/create-announcement.dto';
import { ChangeCourseStatusDto } from './dto/change-course-status.dto';
import { RejectCourseDto } from './dto/reject-course.dto';
import { SetPlatformFeeDto } from './dto/set-platform-fee.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { CourseStatus, UserRole } from '@prisma/client';
import { Cacheable } from '../../common/cache/cache.decorator';
import { HttpCacheInterceptor } from '../../common/cache/cache.interceptor';

import { QueryCoursesDto } from './dto/query-courses.dto';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';

@ApiTags('courses')
@Controller('courses')
export class CoursesController {
  constructor(
    private readonly coursesService: CoursesService,
    private readonly announcementsService: AnnouncementsService,
  ) {}

  // -------------------------------------------------------
  // PUBLIC ROUTES — no auth needed for browsing
  // --------------------------------------------------------

  @Get()
  @UseInterceptors(HttpCacheInterceptor)
  @Cacheable('courses:list', 60)
  @ApiOperation({ summary: 'Browse active courses with filters' })
  findAll(@Query() query: QueryCoursesDto) {
    return this.coursesService.findAll({
      category: query.category,
      level: query.level,
      search: query.search,
      page: query.page,
      limit: query.limit,
      status: CourseStatus.ACTIVE,
    });
  }

  @Get('categories')
  @UseInterceptors(HttpCacheInterceptor)
  @Cacheable('courses:categories', 300)
  @ApiOperation({ summary: 'List all course categories with counts' })
  getCategories() { return this.coursesService.getCategories(); }

  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get course detail (curriculum outline for non-enrolled, full for owner/admin)' })
  findOne(
    @Param('id') id: string,
    @CurrentUser('id') userId?: string,
    @CurrentUser('role') role?: UserRole,
  ) {
    return this.coursesService.findOneForViewer(id, userId, role);
  }

  @Get(':id/checkout')
  @ApiOperation({
    summary: 'Get platform fee + regional tax breakdown for checkout',
    description: 'Only ACTIVE courses; any other status returns 404 (issue #441).',
  })
  @ApiQuery({ name: 'region', required: false, description: 'Region code for tax lookup, e.g. NG, US, GB, EU' })
  getCheckoutBreakdown(@Param('id') id: string, @Query('region') region?: string) {
    return this.coursesService.getCheckoutBreakdown(id, region);
  }

  // -------------------------------------------------------
  // INSTRUCTOR ROUTES
  // --------------------------------------------------------

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Instructor creates a course draft' })
  create(
    @CurrentUser('id') userId: string,
    @CurrentUser('stellarAddress') address: string,
    @Body() dto: CreateCourseDto,
  ) {
    return this.coursesService.create(userId, address, dto);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update course details (instructor)' })
  update(
    @Param('id') id: string,
    @CurrentUser() user: CourseActor,
    @Body() dto: UpdateCourseDto,
  ) {
    return this.coursesService.update(id, user, dto);
  }

  @Post(':id/submit')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit course for admin review (after on-chain registration)' })
  submitForReview(
    @Param('id') id: string,
    @CurrentUser() user: CourseActor,
    @Body() dto: SubmitCourseDto,
  ) {
    return this.coursesService.submitForReview(id, user, dto.txHash);
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Pause, republish or archive a course (owner or admin)',
    description:
      'PAUSED/ARCHIVED courses are removed from the catalog and search but stay ' +
      'accessible to already-enrolled students. Only admins may restore an ARCHIVED ' +
      'course (to PAUSED) or republish a course that was never approved.',
  })
  changeStatus(
    @Param('id') id: string,
    @CurrentUser() user: CourseActor,
    @Body() dto: ChangeCourseStatusDto,
  ) {
    return this.coursesService.changeStatus(id, user, dto.status, dto.reason);
  }

  // --------------------------------------------------------
  // ADMIN ROUTES
  // --------------------------------------------------------

  @Get('admin/pending')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'List pending courses awaiting approval (paginated, oldest first)',
    description: 'Issue #445 — accepts `page`/`limit`; response includes pagination `meta`.',
  })
  getPending(@Query() pagination: PaginationQueryDto) {
    return this.coursesService.findAll({
      status: CourseStatus.PENDING,
      page: pagination.page,
      limit: pagination.limit,
      sortOrder: 'asc',
    });
  }

  @Post(':id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin approves a pending course' })
  approve(@Param('id') id: string, @CurrentUser('id') adminId: string) {
    return this.coursesService.approve(id, adminId);
  }

  @Post(':id/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin rejects a pending course with feedback' })
  reject(
    @Param('id') id: string,
    @CurrentUser('id') adminId: string,
    @Body() dto: RejectCourseDto,
  ) {
    return this.coursesService.reject(id, adminId, dto.reason);
  }

  @Patch(':id/platform-fee')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin overrides the platform fee percentage (0–100) for a course' })
  setPlatformFee(
    @Param('id') id: string,
    @CurrentUser('id') adminId: string,
    @Body() dto: SetPlatformFeeDto,
    @Ip() ipAddress: string,
  ) {
    return this.coursesService.setPlatformFee(id, dto.platformFeePercent, adminId, ipAddress);
  }

  // -------------------------------------------------------
  // COURSE PREREQUISITES (issue #24)
  // --------------------------------------------------------

  @Get(':id/prerequisites')
  @ApiOperation({
    summary: 'List the prerequisite courses of a course',
    description: 'Public read — used by catalog cards an enrollment feedback.',
  })
  getPrerequisites(@Param('id') id: string) {
    return this.coursesService.getPrerequisites(id);
  }

  @Put(':id/prerequisites')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Replace the full prerequisite list of a course',
    description:
      'PUT semantics — the provided array replaces all existing prerequisites ' +
      '(empty array clears them). Rejects self-references and any configuration ' +
      'that would create a circular prerequisite chain (409).',
  })
  setPrerequisites(
    @Param('id') id: string,
    @CurrentUser() user: CourseActor,
    @Body() dto: SetPrerequisitesDto,
  ) {
    return this.coursesService.setPrerequisites(id, user, dto);
  }

  @Delete(':id/prerequisites/:prerequisiteId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove a single prerequisite link from a course' })
  removePrerequisite(
    @Param('id') id: string,
    @Param('prerequisiteId') prerequisiteId: string,
    @CurrentUser() user: CourseActor,
  ) {
    return this.coursesService.removePrerequisite(id, user, prerequisiteId);
  }

  // -------------------------------------------------------
  // STUDENT ROSTER (issue #498)
  // -------------------------------------------------------

  @Get(':id/students')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get paginated student roster for a course (owner or admin only)',
    description: 'Lists enrolled students with progress and last activity without exposing email/phone.',
  })
  getStudents(
    @Param('id') id: string,
    @CurrentUser() user: CourseActor,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.coursesService.getStudentRoster(id, user, pagination.page, pagination.limit);
  }

  // -------------------------------------------------------
  // ANNOUNCEMENTS (issue #362)
  // -------------------------------------------------------

  @Post(':id/announcements')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Post an announcement to all enrolled students in a course',
    description: 'Instructor or admin creates an announcement. Notifications are queued for all enrolled students.',
  })
  createAnnouncement(
    @Param('id') courseId: string,
    @CurrentUser() user: CourseActor,
    @Body() dto: CreateAnnouncementDto,
  ) {
    return this.announcementsService.createAnnouncement(courseId, user, dto);
  }

  @Get(':id/announcements')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get announcements for a course',
    description: 'Enrolled students and course owner/admin can retrieve announcements.',
  })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number (default: 1)' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page (default: 20)' })
  getAnnouncements(
    @Param('id') courseId: string,
    @CurrentUser('id') userId?: string,
    @CurrentUser('role') userRole?: string,
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '20',
  ) {
    return this.announcementsService.getAnnouncementsForCourse(
      courseId,
      parseInt(page, 10),
      parseInt(limit, 10),
      userId,
      userRole,
    );
  }
}
