import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { WaitlistsService } from './waitlists.service';

@ApiTags('waitlists')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('courses/:courseId/waitlist')
export class WaitlistsController {
  constructor(private readonly waitlists: WaitlistsService) {}

  @Get('position')
  @ApiOperation({
    summary: 'Get your waitlist position for a course (issue #635)',
    description:
      "Returns the caller's own waitlist entry: status, 1-based FIFO position " +
      'among waiting students, and how many students are waiting in total. ' +
      '404 when the course does not exist or the caller is not waitlisted.',
  })
  getPosition(@Param('courseId') courseId: string, @CurrentUser('id') userId: string) {
    return this.waitlists.getPosition(courseId, userId);
  }
}
