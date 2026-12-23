// reviews.service.ts
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CacheService } from '../../common/cache/cache.service';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateReviewDto } from './dto/create-review.dto';
import { UpdateReviewDto } from './dto/update-review.dto';
import { ReplyReviewDto } from './dto/reply-review.dto';

export interface ReviewReplyActor {
  id: string;
  stellarAddress?: string | null;
}

@Injectable()
export class ReviewsService {
  private readonly CACHE_NAMESPACE = 'reviews';

  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheService: CacheService,
    private readonly enrollmentsService: EnrollmentsService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  async create(studentId: string, courseId: string, dto: CreateReviewDto) {
    const course = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!course) throw new NotFoundException('Course not found');

    const isEnrolled = await this.enrollmentsService.isEnrolled(studentId, courseId);
    if (!isEnrolled) {
      throw new ForbiddenException('You must be enrolled in this course to leave a review');
    }

    const existing = await this.prisma.courseReview.findUnique({
      where: { courseId_studentId: { courseId, studentId } },
    });
    if (existing) throw new ConflictException('You have already reviewed this course');

    const review = await this.prisma.courseReview.create({
      data: { courseId, studentId, rating: dto.rating, comment: dto.comment },
    });

    await this.recomputeCourseRating(courseId);

    return review;
  }

  async findForCourse(courseId: string, page = 1, limit = 20) {
    const where = { courseId };

    const [data, total] = await this.prisma.$transaction([
      this.prisma.courseReview.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { student: { select: { id: true, name: true, avatarUrl: true } } },
      }),
      this.prisma.courseReview.count({ where }),
    ]);

    return { data, meta: { total, page, limit } };
  }

  async getRatingSummary(courseId: string) {
    // Check cache first
    const cacheKey = this.cacheService.buildKey(`${this.CACHE_NAMESPACE}:summary`, { courseId });
    const cached = await this.cacheService.get(cacheKey);
    if (cached) return cached;

    const course = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!course) throw new NotFoundException('Course not found');

    // Get distribution of ratings (1-5 stars)
    const reviews = await this.prisma.courseReview.findMany({
      where: { courseId },
      select: { rating: true },
    });

    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const review of reviews) {
      if (review.rating >= 1 && review.rating <= 5) {
        distribution[review.rating as 1 | 2 | 3 | 4 | 5] += 1;
      }
    }

    const result = {
      avgRating: course.avgRating,
      totalReviews: course.totalReviews,
      distribution,
    };

    // Cache for 1 hour
    await this.cacheService.set(cacheKey, result, 3600);
    return result;
  }

  async updateMyReview(studentId: string, courseId: string, dto: UpdateReviewDto) {
    const review = await this.prisma.courseReview.findUnique({
      where: { courseId_studentId: { courseId, studentId } },
    });
    if (!review) throw new NotFoundException('Review not found');
    if (review.studentId !== studentId) throw new ForbiddenException('You cannot edit this review');

    const updated = await this.prisma.courseReview.update({
      where: { courseId_studentId: { courseId, studentId } },
      data: {
        ...(dto.rating !== undefined && { rating: dto.rating }),
        ...(dto.comment !== undefined && { comment: dto.comment }),
      },
    });

    await this.recomputeCourseRating(courseId);
    return updated;
  }

  async deleteMyReview(studentId: string, courseId: string) {
    const review = await this.prisma.courseReview.findUnique({
      where: { courseId_studentId: { courseId, studentId } },
    });
    if (!review) throw new NotFoundException('Review not found');
    if (review.studentId !== studentId) throw new ForbiddenException('You cannot delete this review');

    await this.prisma.courseReview.delete({
      where: { courseId_studentId: { courseId, studentId } },
    });

    await this.recomputeCourseRating(courseId);
    return { message: 'Review deleted' };
  }

  async adminDeleteReview(reviewId: string) {
    const review = await this.prisma.courseReview.findUnique({ where: { id: reviewId } });
    if (!review) throw new NotFoundException('Review not found');

    await this.prisma.courseReview.delete({ where: { id: reviewId } });
    await this.recomputeCourseRating(review.courseId);
    return { message: 'Review deleted by admin' };
  }

  private async assertCourseOwnerForReview(
    courseId: string,
    reviewId: string,
    actor: ReviewReplyActor,
  ) {
    const review = await this.prisma.courseReview.findUnique({
      where: { id: reviewId },
      include: {
        course: {
          select: {
            id: true,
            title: true,
            instructorAddress: true,
            instructor: { select: { id: true } },
          },
        },
      },
    });

    if (!review || review.courseId !== courseId) {
      throw new NotFoundException('Review not found');
    }

    const isOwner =
      review.course.instructor?.id === actor.id ||
      review.course.instructorAddress === actor.id ||
      (!!actor.stellarAddress && review.course.instructorAddress === actor.stellarAddress);

    if (!isOwner) {
      throw new ForbiddenException('Only the course owner can reply to reviews');
    }

    return review;
  }

  async addReply(
    courseId: string,
    reviewId: string,
    actor: ReviewReplyActor,
    dto: ReplyReviewDto,
  ) {
    const review = await this.assertCourseOwnerForReview(courseId, reviewId, actor);

    if (review.instructorReply !== null && review.instructorReply !== undefined) {
      throw new ConflictException('A reply already exists for this review');
    }

    const now = new Date();
    const updated = await this.prisma.courseReview.update({
      where: { id: reviewId },
      data: {
        instructorReply: dto.reply,
        repliedAt: now,
        replyUpdatedAt: now,
      },
      include: { student: { select: { id: true, name: true, avatarUrl: true } } },
    });

    await this.notificationsService?.notifyUser(
      review.studentId,
      NotificationType.REVIEW_REPLY,
      'Instructor replied to your review',
      `The instructor of "${review.course.title}" replied to your review.`,
      { courseId, reviewId },
    );

    return updated;
  }

  async updateReply(
    courseId: string,
    reviewId: string,
    actor: ReviewReplyActor,
    dto: ReplyReviewDto,
  ) {
    const review = await this.assertCourseOwnerForReview(courseId, reviewId, actor);

    if (review.instructorReply === null || review.instructorReply === undefined) {
      throw new NotFoundException('No instructor reply found for this review');
    }

    return this.prisma.courseReview.update({
      where: { id: reviewId },
      data: {
        instructorReply: dto.reply,
        replyUpdatedAt: new Date(),
      },
      include: { student: { select: { id: true, name: true, avatarUrl: true } } },
    });
  }

  private async recomputeCourseRating(courseId: string) {
    const agg = await this.prisma.courseReview.aggregate({
      where: { courseId },
      _avg: { rating: true },
      _count: { _all: true },
    });

    await this.prisma.course.update({
      where: { id: courseId },
      data: {
        avgRating: agg._avg.rating ?? 0,
        totalReviews: agg._count._all,
      },
    });

    // Invalidate cache for this course's rating summary
    const cacheKey = this.cacheService.buildKey(`${this.CACHE_NAMESPACE}:summary`, { courseId });
    await this.cacheService.del(cacheKey);
  }
}
