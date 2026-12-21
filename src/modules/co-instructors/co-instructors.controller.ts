import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { CoInstructorsService, CoInstructorActor } from './co-instructors.service';

@ApiTags('co-instructors')
@ApiBearerAuth()
@Controller()
export class CoInstructorsController {
  constructor(private readonly coInstructors: CoInstructorsService) {}

  @Get('courses/:courseId/co-instructors')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: "List a course's co-instructors with shares and statuses (issue #636)",
    description:
      'Contract-derived co-instructor list. Shares are basis points (the ' +
      "contract's unit) plus a percent convenience field. Visible to the " +
      'course instructor, accepted co-instructors, and admins.',
  })
  findCourseCoInstructors(
    @Param('courseId') courseId: string,
    @CurrentUser() viewer: CoInstructorActor,
  ) {
    return this.coInstructors.findCourseCoInstructors(courseId, viewer);
  }

  @Get('co-instructor-invitations')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'List your pending co-instructor invitations (issue #636)',
    description:
      "Only the authenticated caller's own PENDING invitations — the " +
      'lookup address comes from the session, never from the query string.',
  })
  findMyPendingInvitations(
    @CurrentUser('id') userId: string,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.coInstructors.findMyPendingInvitations(userId, pagination.page, pagination.limit);
  }
}
