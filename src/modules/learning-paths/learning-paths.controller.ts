import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiParam, ApiProduces } from '@nestjs/swagger';
import { Response } from 'express';
import { UserRole, LearningPathStatus } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { PathCertificatesService } from '../certificates/path-certificates.service';
import { LearningPathsService } from './learning-paths.service';
import { CreatePathDto } from './dto/create-path.dto';
import { UpdatePathDto } from './dto/update-path.dto';
import { SetPathCoursesDto } from './dto/set-courses.dto';
import { QueryPathsDto } from './dto/query-paths.dto';

// Issue #440 — listing and viewing PUBLISHED paths is public. Anonymous and
// non-admin callers never see DRAFT or ARCHIVED paths; admins (identified by an
// optional bearer token) see everything. All other routes require a login.
@ApiTags('learning-paths')
@Controller('learning-paths')
export class LearningPathsController {
  constructor(
    private readonly pathsService: LearningPathsService,
    private readonly pathCertificates: PathCertificatesService,
  ) {}

  // ----------------------------------------------------------
  // CREATE — admin only
  // ----------------------------------------------------------

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a learning path',
    description:
      'Admin groups related courses into an ordered learning path. ' +
      'The unique slug is auto-derived from the title. Optionally accepts an ' +
      'initial ordered course list whose order must respect prerequisites.',
  })
  create(
    @CurrentUser('id') adminId: string,
    @Body() dto: CreatePathDto,
  ) {
    return this.pathsService.create(adminId, dto);
  }

  // ----------------------------------------------------------
  // LIST — students see PUBLISHED only, admins see all
  // ----------------------------------------------------------

  @Get()
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({
    summary: 'List learning paths',
    description:
      'Public. Paginated listing ordered newest first. Anonymous and non-admin callers receive only ' +
      'PUBLISHED paths; admins may filter by ?status=DRAFT|PUBLISHED|ARCHIVED.',
  })
  findAll(
    @CurrentUser('role') role: UserRole | undefined,
    @Query() query: QueryPathsDto,
  ) {
    return this.pathsService.findAll(
      {
        page: query.page,
        limit: query.limit,
        search: query.search,
        status: query.status as LearningPathStatus | undefined,
      },
      role === UserRole.ADMIN,
    );
  }

  // ----------------------------------------------------------
  // MY PATHS — declared before ':id' so "my" is not read as a path id
  // ----------------------------------------------------------

  @Get('my')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN, UserRole.INSTRUCTOR, UserRole.STUDENT)
  @ApiOperation({ summary: 'List the learning paths the current user has started, with progress' })
  findMine(
    @CurrentUser('id') studentId: string,
    @Query() query: PaginationQueryDto,
  ) {
    return this.pathsService.findMine(studentId, query.page, query.limit);
  }

  // ----------------------------------------------------------
  // GET ONE
  // ----------------------------------------------------------

  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get learning path detail with its ordered courses (public for PUBLISHED paths)' })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  findOne(@Param('id') id: string, @CurrentUser('role') role: UserRole | undefined) {
    return this.pathsService.findOneForViewer(id, role === UserRole.ADMIN);
  }

  // ----------------------------------------------------------
  // UPDATE / DELETE — admin only
  // ----------------------------------------------------------

  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Update title/description/cover of a learning path',
    description: 'The slug is regenerated when the title changes.',
  })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  update(@Param('id') id: string, @Body() dto: UpdatePathDto) {
    return this.pathsService.update(id, dto);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete a learning path',
    description: 'Removes the path; course associations are removed via CASCADE.',
  })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  remove(@Param('id') id: string) {
    return this.pathsService.remove(id);
  }

  // ----------------------------------------------------------
  // CURRICULUM BUILDER — replace the ordered course list
  // ----------------------------------------------------------

  @Put(':id/courses')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Replace the ordered course list of a learning path',
    description:
      'Full replacement of the path curriculum. Array index defines course position. ' +
      'Validates that all courses are ACTIVE and that any prerequisite contained ' +
      'in the path appears earlier in the list. Returns 400 on violations.',
  })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  replaceCourses(@Param('id') id: string, @Body() dto: SetPathCoursesDto) {
    return this.pathsService.replaceCourses(id, dto.courseIds);
  }

  // ----------------------------------------------------------
  // PUBLISHING STATUS
  // ----------------------------------------------------------

  @Post(':id/publish')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Publish a learning path',
    description:
      'Requires at least 2 courses and re-validates prerequisite ordering before publishing.',
  })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  publish(@Param('id') id: string) {
    return this.pathsService.publish(id);
  }

  @Post(':id/unpublish')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Unpublish a learning path back to DRAFT' })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  unpublish(@Param('id') id: string) {
    return this.pathsService.unpublish(id);
  }

  // ----------------------------------------------------------
  // STUDENT ENROLLMENT AND CERTIFICATE
  // ----------------------------------------------------------

  @Post(':id/enroll')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN, UserRole.INSTRUCTOR, UserRole.STUDENT)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start a learning path',
    description:
      'Adds a PUBLISHED path to the current user’s dashboard. Safe to repeat. Does not ' +
      'enroll the user in the courses, which are still purchased individually.',
  })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  enroll(
    @CurrentUser('id') studentId: string,
    @Param('id') id: string,
  ) {
    return this.pathsService.enroll(id, studentId);
  }

  @Get(':id/certificate/download')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN, UserRole.INSTRUCTOR, UserRole.STUDENT)
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'Download the current user’s certificate for a completed path' })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  async downloadCertificate(
    @CurrentUser('id') studentId: string,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.pathCertificates.getPdf(studentId, id);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
    });
    res.end(buffer);
  }

  // ----------------------------------------------------------
  // STUDENT PROGRESS ACROSS THE PATH
  // ----------------------------------------------------------

  @Get(':id/progress')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @Roles(UserRole.ADMIN, UserRole.INSTRUCTOR, UserRole.STUDENT)
  @ApiOperation({
    summary: 'Get the current user’s progress across a learning path',
    description:
      'Per-course enrollment state, progress %, prerequisite satisfaction and an ' +
      'overall percentComplete plus the next available course to take.',
  })
  @ApiParam({ name: 'id', description: 'Learning path UUID' })
  getProgress(
    @CurrentUser('id') studentId: string,
    @Param('id') id: string,
  ) {
    return this.pathsService.getPathProgress(id, studentId);
  }
}
