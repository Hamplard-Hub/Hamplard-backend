// reviews.controller.ts
import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { ReviewsService } from './reviews.service';
import { CreateReviewDto } from './dto/create-review.dto';
import { UpdateReviewDto } from './dto/update-review.dto';
import { ReplyReviewDto } from './dto/reply-review.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';

@ApiTags('reviews')
@Controller('courses')
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Post(':courseId/reviews')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Rate and review a course the student is enrolled in' })
  create(
    @Param('courseId') courseId: string,
    @CurrentUser('id') studentId: string,
    @Body() dto: CreateReviewDto,
  ) {
    return this.reviewsService.create(studentId, courseId, dto);
  }

  @Get(':courseId/reviews/summary')
  @ApiOperation({ summary: 'Get course rating distribution (histogram) and average' })
  getRatingSummary(@Param('courseId') courseId: string) {
    return this.reviewsService.getRatingSummary(courseId);
  }

  @Get(':courseId/reviews')
  @ApiOperation({ summary: 'List reviews for a course, paginated' })
  findForCourse(
    @Param('courseId') courseId: string,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.reviewsService.findForCourse(courseId, pagination.page, pagination.limit);
  }

  @Patch(':courseId/reviews/me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit the authenticated user\'s own review' })
  updateMyReview(
    @Param('courseId') courseId: string,
    @CurrentUser('id') studentId: string,
    @Body() dto: UpdateReviewDto,
  ) {
    return this.reviewsService.updateMyReview(studentId, courseId, dto);
  }

  @Delete(':courseId/reviews/me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete the authenticated user\'s own review' })
  deleteMyReview(
    @Param('courseId') courseId: string,
    @CurrentUser('id') studentId: string,
  ) {
    return this.reviewsService.deleteMyReview(studentId, courseId);
  }

  @Post(':courseId/reviews/:reviewId/reply')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Course owner: add a public reply to a course review' })
  addReply(
    @Param('courseId') courseId: string,
    @Param('reviewId') reviewId: string,
    @CurrentUser() user: { id: string; stellarAddress?: string | null },
    @Body() dto: ReplyReviewDto,
  ) {
    return this.reviewsService.addReply(courseId, reviewId, user, dto);
  }

  @Patch(':courseId/reviews/:reviewId/reply')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Course owner: edit the public reply on a course review' })
  updateReply(
    @Param('courseId') courseId: string,
    @Param('reviewId') reviewId: string,
    @CurrentUser() user: { id: string; stellarAddress?: string | null },
    @Body() dto: ReplyReviewDto,
  ) {
    return this.reviewsService.updateReply(courseId, reviewId, user, dto);
  }

  @Delete(':courseId/reviews/:reviewId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Admin: delete any review by id' })
  adminDeleteReview(@Param('reviewId') reviewId: string) {
    return this.reviewsService.adminDeleteReview(reviewId);
  }
}
