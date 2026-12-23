import {
  Controller, Get, Post, Patch, Delete, Body, Param, UseGuards, HttpCode, HttpStatus,
  UseInterceptors, UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { LessonsService } from './lessons.service';
import { DripScheduleService } from './drip-schedule.service';
import { LessonResourcesService } from './lesson-resources.service';
import { UploadLessonResourceDto } from './dto/upload-lesson-resource.dto';
import { ConfigureCourseDripDto } from './dto/configure-course-drip.dto';
import { ConfigureLessonDripDto } from './dto/configure-lesson-drip.dto';
import { OverrideInstructorDripDto } from './dto/override-instructor-drip.dto';
import { UpdateLessonThumbnailDto } from './dto/update-lesson-thumbnail.dto';
import { CreateModuleDto } from './dto/create-module.dto';
import { CreateLessonDto } from './dto/create-lesson.dto';
import { CompleteLessonDto } from './dto/complete-lesson.dto';
import { RecordLessonProgressDto } from './dto/record-lesson-progress.dto';
import { UpdateModuleDto } from './dto/update-module.dto';
import { UpdateLessonDto } from './dto/update-lesson.dto';
import { ReorderCourseContentDto } from './dto/reorder-course-content.dto';
import { CreateLessonNoteDto } from './dto/create-lesson-note.dto';
import { UpdateLessonNoteDto } from './dto/update-lesson-note.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';

@ApiTags('lessons')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('lessons')
export class LessonsController {
  constructor(
    private readonly lessonsService: LessonsService,
    private readonly dripScheduleService: DripScheduleService,
    private readonly lessonResources: LessonResourcesService,
  ) {}

  @Get(':id')
  @ApiOperation({
    summary: 'Get lesson content (validating drip unlock schedule)',
    description:
      'The returned videoUrl is a short-lived signed URL (see videoUrlExpiresAt); ' +
      're-fetch the lesson to get a fresh one once it expires.',
  })
  async findOne(@Param('id') id: string, @CurrentUser() user: any) {
    if (user?.id) {
      await this.dripScheduleService.validateLessonAccess(user, id);
    }
    return this.lessonsService.findLessonForViewer(id);
  }

  // ----------------------------------------------------------
  // DOWNLOADABLE RESOURCES (Issue #499)
  // ----------------------------------------------------------

  @Get(':id/resources')
  @ApiOperation({
    summary: 'List downloadable resources of a lesson',
    description:
      'Follows the lesson access rules (free preview, or enrolled and drip-unlocked; ' +
      'course owner and admins always). Each resource carries a short-lived signed downloadUrl.',
  })
  listResources(@Param('id') lessonId: string, @CurrentUser() user: any) {
    return this.lessonResources.list(lessonId, user);
  }

  @Post(':id/resources')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    // Hard ceiling at multer level (mirrors the document category's default);
    // the configured per-category limit is enforced by UploadsService.
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload a downloadable resource (PDF, JPEG, PNG, WebP) to a lesson' })
  uploadResource(
    @Param('id') lessonId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: UploadLessonResourceDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonResources.upload(lessonId, file, dto.title, user);
  }

  @Delete(':id/resources/:resourceId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a lesson resource and its stored file' })
  deleteResource(
    @Param('id') lessonId: string,
    @Param('resourceId') resourceId: string,
    @CurrentUser() user: any,
  ) {
    return this.lessonResources.remove(lessonId, resourceId, user);
  }

  @Post('modules')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a course module' })
  createModule(
    @Body() dto: CreateModuleDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.createModule(dto.courseId, dto.title, dto.position, user);
  }

  @Post()
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a lesson to a module' })
  createLesson(
    @Body() dto: CreateLessonDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.createLesson(dto.moduleId, dto, user);
  }

  @Patch('modules/:moduleId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rename or reposition a course module' })
  updateModule(
    @Param('moduleId') moduleId: string,
    @Body() dto: UpdateModuleDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.updateModule(moduleId, dto, user);
  }

  @Delete('modules/:moduleId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a course module and all of its lessons' })
  deleteModule(
    @Param('moduleId') moduleId: string,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.deleteModule(moduleId, user);
  }

  @Patch('courses/:courseId/reorder')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Bulk reorder modules and lessons of a course' })
  reorderCourseContent(
    @Param('courseId') courseId: string,
    @Body() dto: ReorderCourseContentDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.reorderCourseContent(courseId, dto, user);
  }

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit a lesson' })
  updateLesson(
    @Param('id') lessonId: string,
    @Body() dto: UpdateLessonDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.updateLesson(lessonId, dto, user);
  }

  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a lesson' })
  deleteLesson(
    @Param('id') lessonId: string,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.deleteLesson(lessonId, user);
  }

  @Patch(':id/thumbnail')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set or update the thumbnail URL for a lesson' })
  updateThumbnail(
    @Param('id') lessonId: string,
    @Body() dto: UpdateLessonThumbnailDto,
    @CurrentUser() user: any,
  ) {
    return this.lessonsService.updateThumbnailUrl(
      lessonId,
      dto.thumbnailUrl,
      user,
    );
  }

  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark a lesson as completed (student)' })
  markComplete(
    @Param('id') lessonId: string,
    @CurrentUser('id') studentId: string,
    @Body() dto: CompleteLessonDto,
  ) {
    return this.lessonsService.markLessonComplete(
      studentId, dto.enrollmentId, lessonId, dto.watchedSecs,
    );
  }

  @Patch(':id/progress')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update video watch position' })
  updateProgress(
    @Param('id') lessonId: string,
    @CurrentUser('id') studentId: string,
    @Body() dto: RecordLessonProgressDto,
  ) {
    return this.lessonsService.updateWatchProgress(
      studentId, dto.enrollmentId, lessonId, dto.watchedSecs,
    );
  }

  // ----------------------------------------------------------
  // LESSON BOOKMARKS (Issue #489)
  // ----------------------------------------------------------

  @Post(':lessonId/bookmarks')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Bookmark a lesson' })
  createBookmark(
    @Param('lessonId') lessonId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.lessonsService.createBookmark(studentId, lessonId);
  }

  @Get('bookmarks/my')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get all bookmarked lessons' })
  getMyBookmarks(@CurrentUser('id') studentId: string) {
    return this.lessonsService.getBookmarks(studentId);
  }

  @Delete(':lessonId/bookmarks')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a lesson bookmark' })
  deleteBookmark(
    @Param('lessonId') lessonId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.lessonsService.deleteBookmark(studentId, lessonId);
  }

  // ----------------------------------------------------------
  // LESSON NOTES (Issue #489)
  // ----------------------------------------------------------

  @Post(':lessonId/notes')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a timestamped note on a lesson' })
  createNote(
    @Param('lessonId') lessonId: string,
    @CurrentUser('id') studentId: string,
    @Body() dto: CreateLessonNoteDto,
  ) {
    return this.lessonsService.createNote(studentId, lessonId, dto);
  }

  @Get(':lessonId/notes')
  @ApiOperation({ summary: 'Get all notes for a lesson' })
  getNotes(@Param('lessonId') lessonId: string, @CurrentUser('id') studentId?: string) {
    if (!studentId) {
      throw new Error('Authentication required');
    }
    return this.lessonsService.getNotes(studentId, lessonId);
  }

  @Get('notes/my')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get all notes by the authenticated student' })
  getMyNotes(@CurrentUser('id') studentId: string) {
    return this.lessonsService.getNotesByStudent(studentId);
  }

  @Patch('notes/:noteId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update a note' })
  updateNote(
    @Param('noteId') noteId: string,
    @CurrentUser('id') studentId: string,
    @Body() dto: UpdateLessonNoteDto,
  ) {
    return this.lessonsService.updateNote(studentId, noteId, dto);
  }

  @Delete('notes/:noteId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a note' })
  deleteNote(
    @Param('noteId') noteId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.lessonsService.deleteNote(studentId, noteId);
  }

  // ----------------------------------------------------------
  // DRIP CONTENT SCHEDULER ENDPOINTS (Issue #98)
  // ----------------------------------------------------------

  @Post('courses/:courseId/drip-schedule')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Configure drip schedule pacing for a course (Instructor/Admin)',
    description:
      'Unlock schedules for active enrollments are recalculated asynchronously in the background.',
  })
  configureCourseDrip(
    @Param('courseId') courseId: string,
    @CurrentUser('id') instructorId: string,
    @Body() dto: ConfigureCourseDripDto,
  ) {
    return this.dripScheduleService.configureCourseDrip(courseId, instructorId, dto);
  }

  @Get('courses/:courseId/drip-schedule')
  @ApiOperation({ summary: 'Get student drip schedule and next unlock date for a course' })
  getStudentDripSchedule(
    @Param('courseId') courseId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.dripScheduleService.getStudentDripSchedule(studentId, courseId);
  }

  @Patch(':id/drip-schedule')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Configure specific unlock delay or date for a lesson (Instructor/Admin)',
    description:
      'Unlock schedules for active enrollments are recalculated asynchronously in the background.',
  })
  configureLessonDrip(
    @Param('id') lessonId: string,
    @CurrentUser('id') instructorId: string,
    @Body() dto: ConfigureLessonDripDto,
  ) {
    return this.dripScheduleService.configureLessonDrip(lessonId, instructorId, dto);
  }

  @Post('enrollments/:enrollmentId/drip-override')
  @UseGuards(RolesGuard)
  @Roles(UserRole.INSTRUCTOR, UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Override drip schedule pacing for a student enrollment (Instructor/Admin)' })
  overrideInstructorDrip(
    @Param('enrollmentId') enrollmentId: string,
    @CurrentUser('id') instructorId: string,
    @Body() body: OverrideInstructorDripDto,
  ) {
    return this.dripScheduleService.overrideInstructorDrip(
      instructorId,
      enrollmentId,
      body.lessonId,
      body.unlockAt,
    );
  }
}
