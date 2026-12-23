import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { NotificationsService } from '../notifications/notifications.service';
import { FeeCalculatorService } from '../billing/fee-calculator.service';
import { SearchService, CourseSearchDocument } from '../search/search.service';
import { CacheService } from '../../common/cache/cache.service';
import { CdnService } from '../uploads/cdn.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { CourseStatus, NotificationType, UserRole, AuditAction, AuditTargetType, EnrollmentStatus, Prisma } from '@prisma/client';
import { CreateCourseDto } from './dto/create-course.dto';
import { UpdateCourseDto } from './dto/update-course.dto';
import { MAX_COURSE_PREREQUISITES, SetPrerequisitesDto } from './dto/set-prerequisites.dto';
import { ManualCourseStatus } from './dto/change-course-status.dto';

/** Wishlist entries read per batch for price-drop notifications (Issue #592). */
const PRICE_DROP_FANOUT_BATCH_SIZE = 500;

/** Authenticated caller as attached to the request by JwtStrategy. */
export interface CourseActor {
  id: string;
  stellarAddress?: string | null;
  role: UserRole;
}

/**
 * Structural view of a course curriculum used by the lesson-media and public
 * outline mappers. Prisma payloads (and restore/backup payloads shaped like
 * them) satisfy these interfaces, so the mappers stay typed without `any`.
 */
interface LessonView {
  id: string;
  moduleId: string;
  title: string;
  type: string;
  duration?: number | null;
  position: number;
  isFree: boolean;
  videoUrl?: string | null | undefined;
  videoRenditions?: unknown;
  content?: string | null;
  resourceUrl?: string | null;
}

interface ModuleView {
  lessons: LessonView[];
}

interface CourseView {
  modules: ModuleView[];
}


/** Wishlist entries notified per batch on a price drop (issue #592). */
const PRICE_DROP_NOTIFY_BATCH_SIZE = 500;

@Injectable()
export class CoursesService {
  private readonly logger = new Logger(CoursesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly feeCalculator: FeeCalculatorService,
    private readonly searchService: SearchService,
    private readonly cache: CacheService,
    private readonly config: ConfigService,
    private readonly cdn: CdnService,
    private readonly stellar: StellarService,
  ) {}

  /** Issue #92 — invalidate cached course listings/categories on content updates. */
  private async invalidateCourseCaches(): Promise<void> {
    await Promise.all([
      this.cache.invalidateNamespace('courses:list'),
      this.cache.invalidateNamespace('courses:categories'),
    ]);
  }

  // -----------------------------------------------------
  // COURSE CAPACITY (issue #637 — contract is the source of truth)
  // -----------------------------------------------------

  /**
   * Capacity of a course as configured on-chain, read through the Redis cache
   * so course endpoints do not simulate a contract call per request.
   *
   * Never writes to the cache on failure: a stale-but-valid value survives an
   * RPC outage instead of being replaced by nulls, and a cold miss returns
   * nulls without persisting them.
   */
  async getCourseCapacity(courseId: string): Promise<{
    capacity: number | null;
    capacityMode: 'Lifetime' | 'Concurrent';
    seatsRemaining: number | null;
  } | null> {
    const key = this.cache.buildKey('courses:capacity', { courseId });
    try {
      const cached = await this.cache.get<{
        capacity: number | null;
        capacityMode: 'Lifetime' | 'Concurrent';
        seatsRemaining: number | null;
      }>(key);
      if (cached) return cached;
    } catch {
      /* CacheService already logs read failures; fall through to the chain. */
    }

    try {
      const onChain = await this.stellar.getCourseCapacityOnChain(courseId);
      if (!onChain) return null; // not registered on-chain — do not cache
      const value = {
        capacity: onChain.capacity,
        capacityMode: onChain.capacityMode,
        seatsRemaining: onChain.seatsRemaining,
      };
      await this.cache.set(key, value, 300);
      return value;
    } catch (error) {
      this.logger.warn(
        `Capacity read failed for course ${courseId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Drop the cached capacity for one course (enrollment/capacity events). */
  async invalidateCourseCapacity(courseId: string): Promise<void> {
    await this.cache.del(this.cache.buildKey('courses:capacity', { courseId }));
  }

  /**
   * Spread `capacity`, `capacityMode` and `seatsRemaining` onto a course
   * object. Unlimited (or not-yet-synced) courses get nulls, as required.
   */
  async attachCourseCapacity<T extends { id: string }>(
    course: T,
  ): Promise<
    T & {
      capacity: number | null;
      capacityMode: 'Lifetime' | 'Concurrent' | null;
      seatsRemaining: number | null;
    }
  > {
    const capacity = await this.getCourseCapacity(course.id);
    return {
      ...course,
      capacity: capacity?.capacity ?? null,
      capacityMode: capacity?.capacityMode ?? null,
      seatsRemaining: capacity?.seatsRemaining ?? null,
    };
  }

  /** Notify every current wishlist entry once when a course's price decreases. */
  private async notifyWishlistersOfPriceDrop(
    courseId: string,
    courseTitle: string,
    previousPrice: number,
    currentPrice: number,
  ): Promise<void> {
    if (currentPrice >= previousPrice) return;

    // Wishlist entries are read in id-ordered batches (Issue #592) so a
    // heavily wishlisted course never loads every entry at once.
    let cursor: string | undefined;
    while (true) {
      const wishlistItems = await this.prisma.wishlistItem.findMany({
        where: { courseId },
        select: { id: true, studentId: true },
        orderBy: { id: 'asc' },
        take: PRICE_DROP_FANOUT_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });

      await Promise.all(
        wishlistItems.map(({ studentId }) =>
          this.notifications.notifyUser(
            studentId,
            NotificationType.COURSE_PRICE_DROP,
            'A wishlisted course is now cheaper',
            `The price of "${courseTitle}" dropped from ${previousPrice} to ${currentPrice}.`,
            { courseId, previousPrice, currentPrice },
          ),
        ),
      );

      if (wishlistItems.length < PRICE_DROP_FANOUT_BATCH_SIZE) break;
      cursor = wishlistItems[wishlistItems.length - 1].id;
    }
  }

  /**
   * Issue #241 — only the course's instructor (matched by stellarAddress or id
   * against `instructorAddress`) or an ADMIN may mutate a course.
   */
  assertCourseOwner(course: { instructorAddress: string }, user: CourseActor): void {
    if (user.role === UserRole.ADMIN) return;

    const isOwner =
      (!!user.stellarAddress && user.stellarAddress === course.instructorAddress) ||
      user.id === course.instructorAddress;

    if (!isOwner) {
      throw new ForbiddenException('Only the course instructor or an admin can modify this course');
    }
  }

  // ----------------------------------------------------------
  // -----------------------------------------------------
  // CREATE
  // -----------------------------------------------------

  /**
   * Instructor creates a course draft in the backend DB.
   * The course starts as Draft until the instructor submits it for review.
   * On submission, status becomes PENDING and admin is notified.
   *
   * Does NOT index into search — only ACTIVE courses are searchable.
   *
   * Issue #242: Platform fee is set from config (not from instructor DTO).
   * Only admins can override via setPlatformFee().
   */
  async create(instructorId: string, instructorAddress: string, dto: CreateCourseDto) {
    const existing = await this.prisma.course.findUnique({ where: { id: dto.courseId } });
    if (existing) throw new ConflictException(`Course ID ${dto.courseId} already exists`);

    // Get platform fee from config (default 20%)
    const platformFeePercent = Number(this.config.get('PLATFORM_FEE_PERCENT', 20));

    const course = await this.prisma.course.create({
      data: {
        id: dto.courseId,
        instructorAddress,
        title: dto.title,
        description: dto.description,
        category: dto.category,
        level: dto.level ?? 'Beginner',
        language: dto.language ?? 'English',
        thumbnailUrl: dto.thumbnailUrl,
        previewVideoUrl: dto.previewVideoUrl,
        price: dto.price,
        platformFeePercent: platformFeePercent,
        status: CourseStatus.DRAFT,
      },
    });

    this.logger.log(`Course created (draft): ${course.id} by ${instructorAddress}`);
    await this.invalidateCourseCaches();
    return course;
  }

  // -----------------------------------------------------
  // SUBMIT FOR REVIEW
  // -----------------------------------------------------

  /**
   * Instructor submits a DRAFT course for admin review → PENDING.
   * Called after the instructor has also registered the course on-chain.
   */
  async submitForReview(courseId: string, user: CourseActor, txHash?: string) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    this.assertCourseOwner(course, user);

    if (course.status !== CourseStatus.DRAFT) {
      throw new ForbiddenException('Only DRAFT courses can be submitted for review');
    }

    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: {
        status: CourseStatus.PENDING,
        txHash: txHash ?? course.txHash,
        // Issue #444: feedback from a previous rejection must not carry over
        // into the new review round.
        rejectionReason: null,
        rejectedAt: null,
      },
    });

    this.logger.log(`Course ${courseId} submitted for review`);

    // Issue #338 — notify every admin that a course is waiting for review
    await this.notifications.notifyAdmins(
      NotificationType.COURSE_SUBMITTED_FOR_REVIEW,
      'Course submitted for review',
      `"${course.title}" by ${course.instructor?.name ?? 'an instructor'} is awaiting review`,
      {
        courseId,
        instructorId: course.instructor?.id,
        instructorAddress: course.instructorAddress,
      },
    );
    return updated;
  }

  // -----------------------------------------------------
  // APPROVE / REJECT (admin)
  // -----------------------------------------------------

  async approve(courseId: string, adminId: string, ipAddress?: string) {
    const course = await this.findOne(courseId, { isAdmin: true });
    if (course.status !== CourseStatus.PENDING) {
      throw new ForbiddenException('Only PENDING courses can be approved');
    }

    const updated = await this.prisma.course.update({
      where: { id: courseId },
      // Rejection feedback is internal to the review loop; never publish it.
      data: {
        status: CourseStatus.ACTIVE,
        approvedAt: new Date(),
        rejectionReason: null,
        rejectedAt: null,
      },
    });

    // Index the approved course into the search engine
    await this.indexCourseForSearch(updated.id);

    // Notify instructor
    const instructor = await this.prisma.user.findUnique({
      where: { stellarAddress: course.instructorAddress },
    });
    if (instructor) {
      await this.notifications.notifyUser(
        instructor.id,
        NotificationType.COURSE_APPROVED,
        'Your course has been approved!',
        `"${course.title}" is now live on Hamplard. Students can start enrolling.`,
        { courseId },
      );
    }

    // Issue #492 — Notify followers of the instructor about the new course
    if (instructor) {
      const followers = await this.prisma.follower.findMany({
        where: { instructorId: instructor.id },
        select: { followerId: true },
      });

      await Promise.all(
        followers.map(({ followerId }) =>
          this.notifications.notifyUser(
            followerId,
            NotificationType.COURSE_APPROVED,
            'New course from an instructor you follow',
            `"${course.title}" is now available. Check it out!`,
            { courseId, instructorId: instructor.id, instructorName: instructor.name },
          ),
        ),
      );
    }

    // Audit log
    await this.prisma.adminAuditLog.create({
      data: {
        actorId: adminId,
        action: AuditAction.COURSE_APPROVED,
        targetType: AuditTargetType.COURSE,
        targetId: courseId,
        metadata: { courseTitle: course.title, instructorAddress: course.instructorAddress },
        ipAddress,
      },
    });

    this.logger.log(`Course approved: ${courseId}`);
    await this.invalidateCourseCaches();
    return updated;
  }

  async reject(courseId: string, adminId: string, reason: string, ipAddress?: string) {
    const course = await this.findOne(courseId, { isAdmin: true });
    if (course.status !== CourseStatus.PENDING) {
      throw new ForbiddenException('Only PENDING courses can be rejected');
    }

    // Issue #444: persist the feedback so the instructor can still read it in
    // the course detail after the notification is gone.
    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: { status: CourseStatus.DRAFT, rejectionReason: reason, rejectedAt: new Date() },
    });

    const instructor = await this.prisma.user.findUnique({
      where: { stellarAddress: course.instructorAddress },
    });
    if (instructor) {
      await this.notifications.notifyUser(
        instructor.id,
        NotificationType.COURSE_REJECTED,
        'Course review feedback',
        `Your course "${course.title}" needs some changes before approval. Reason: ${reason}`,
        { courseId, reason },
      );
    }

    // Audit log
    await this.prisma.adminAuditLog.create({
      data: {
        actorId: adminId,
        action: AuditAction.COURSE_REJECTED,
        targetType: AuditTargetType.COURSE,
        targetId: courseId,
        metadata: {
          courseTitle: course.title,
          instructorAddress: course.instructorAddress,
          reason,
        },
        ipAddress,
      },
    });

    await this.invalidateCourseCaches();
    return updated;
  }

  // -----------------------------------------------------
  // READ
  // -----------------------------------------------------

  async findAll(filters: {
    category?: string;
    level?: string;
    status?: CourseStatus;
    instructorAddress?: string;
    search?: string;
    page?: number;
    limit?: number;
    /** Sort by creation date; `asc` = oldest first (admin review queue, issue #445). */
    sortOrder?: 'asc' | 'desc';
  }) {
    const {
      category,
      level,
      status,
      instructorAddress,
      search,
      page = 1,
      limit = 20,
      sortOrder = 'desc',
    } = filters;

    const where: Prisma.CourseWhereInput = {};
    if (category)          where.category = category;
    if (level)             where.level = level;
    if (status)            where.status = status;
    if (instructorAddress) where.instructorAddress = instructorAddress;
    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [courses, total] = await this.prisma.$transaction([
      this.prisma.course.findMany({
        where,
        include: {
          instructor: { select: { name: true, stellarAddress: true, avatarUrl: true } },
          _count: { select: { enrollments: true } },
        },
        // `id` tiebreaker keeps page boundaries stable when createdAt values collide,
        // so consecutive pages never duplicate or skip rows.
        orderBy: [{ createdAt: sortOrder }, { id: sortOrder }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.course.count({ where }),
    ]);

    // Issue #637 — contract-derived capacity (cached; nulls on a failed read).
    const data = await Promise.all(courses.map((course) => this.attachCourseCapacity(course)));

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  /**
   * Public course detail view.
   *
   * - Non-ACTIVE courses are hidden (404) unless the caller is the owner or an admin.
   * - Owners/admins receive the full course with all lesson content.
   * - Enrolled students receive the full curriculum.
   * - Anonymous/non-enrolled callers receive a curriculum outline only
   *   (title, type, duration, isFree) and content only for isFree lessons.
   */
  async findOne(
    id: string,
    viewer?: { userId?: string; stellarAddress?: string; isAdmin?: boolean; role?: string },
  ) {
    const course = await this.prisma.course.findUnique({
      where: { id },
      include: {
        instructor: {
          select: { id: true, name: true, stellarAddress: true, avatarUrl: true, bio: true },
        },
        modules: {
          orderBy: { position: 'asc' },
          include: {
            lessons: { orderBy: { position: 'asc' } },
          },
        },
        _count: { select: { enrollments: true } },
      },
    });
    if (!course) throw new NotFoundException(`Course ${id} not found`);

    const instructorUserId = course.instructor?.id;
    // Issue #637 — capacity fields ride along on every detail view branch.
    const withCapacity = await this.attachCourseCapacity(course);

    const isOwner =
      (!!viewer?.stellarAddress && viewer.stellarAddress === course.instructorAddress) ||
      (!!viewer?.userId &&
        (viewer.userId === course.instructorAddress || viewer.userId === instructorUserId));
    const isAdmin = !!viewer?.isAdmin || viewer?.role === UserRole.ADMIN || viewer?.role === 'ADMIN';

    // Owners and admins always get the full view (with signed media URLs).
    if (isOwner || isAdmin) {
      return this.withLessonMedia(withCapacity, () => true);
    }

    if (course.status !== CourseStatus.ACTIVE) {
      // Paused/archived courses are delisted but stay accessible to students
      // who already enrolled (#331). Every other non-ACTIVE course is hidden.
      const isDelisted =
        course.status === CourseStatus.PAUSED || course.status === CourseStatus.ARCHIVED;
      if (isDelisted && (await this.isEnrolled(course.id, viewer))) {
        return withCapacity;
      }
      throw new NotFoundException(`Course ${id} not found`);
    }

    // Enrolled students get the full curriculum.
    // Enrolled students get the full curriculum. Paid lesson videos are only
    // handed out (as short-lived signed URLs) by GET /lessons/:id, after the
    // drip schedule check — issue #335.
    const isEnrolled = await this.isEnrolled(course.id, viewer);
    if (isEnrolled) {
      return this.withLessonMedia(withCapacity, (lesson) => !!lesson.isFree);
    }

    // Anonymous / non-enrolled callers: return a curriculum outline.
    return this.toPublicOutline(withCapacity);
  }

  async findOneForViewer(id: string, userId?: string, role?: UserRole) {
    return this.findOne(id, { userId, isAdmin: role === UserRole.ADMIN });
  }

  /**
   * Public checkout fee/tax breakdown.
   *
   * Issue #441: only ACTIVE (purchasable) courses are visible here. The status
   * is part of the query itself, so DRAFT/PENDING/PAUSED/ARCHIVED courses get
   * the same 404 as unknown ids — callers cannot tell them apart, and the
   * title/price of unpublished courses never leaves the database. Owners and
   * admins have no use for a checkout quote on a course nobody can buy, so no
   * ownership bypass is offered.
   */
  async getCheckoutBreakdown(courseId: string, region?: string) {
    const course = await this.prisma.course.findFirst({
      where: { id: courseId, status: CourseStatus.ACTIVE },
      select: { id: true, title: true, price: true, platformFeePercent: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);

    return {
      courseId: course.id,
      courseTitle: course.title,
      // computeBreakdown is async (DB-backed tax rates); without the await the
      // spread copied nothing and checkout returned no fee/tax fields.
      ...(await this.feeCalculator.computeBreakdown({
        coursePrice: Number(course.price),
        platformFeePercent: course.platformFeePercent,
        region,
      })),
    };
  }

  /** Returns true when the viewer has an active or completed enrollment in the course. */
  private async isEnrolled(
    courseId: string,
    viewer?: { userId?: string; stellarAddress?: string },
  ): Promise<boolean> {
    if (!viewer?.userId && !viewer?.stellarAddress) return false;
    const enrollment = await this.prisma.enrollment.findFirst({
      where: {
        courseId,
        status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
        ...(viewer.userId
          ? { studentId: viewer.userId }
          : { student: { stellarAddress: viewer.stellarAddress } }),
      },
      select: { id: true },
    });
    return !!enrollment;
  }

  /**
   * Issue #335: lesson videos are private assets. Lessons the viewer may play
   * here get a short-lived signed URL; the rest have their videoUrl removed.
   */
  private withLessonMedia<T extends CourseView>(
    course: T,
    canPlay: (lesson: LessonView) => boolean,
  ): T {
    return {
      ...course,
      modules: course.modules.map((module) => ({
        ...module,
        lessons: module.lessons.map((lesson) => {
          if (!canPlay(lesson)) {
            const rest = { ...lesson };
            delete rest.videoUrl;
            return rest;
          }
          const signed = this.cdn.signLessonMediaUrl(lesson.videoUrl);
          return {
            ...lesson,
            videoUrl: signed?.url ?? null,
            videoUrlExpiresAt: signed?.expiresAt ?? null,
          };
        }),
      })),
    } as T;
  }

  /**
   * Strips paid lesson content from a course, keeping only the outline
   * fields (title, type, duration, isFree) plus content for free lessons.
   */
  private toPublicOutline<T extends CourseView>(course: T): T {
    return {
      ...course,
      modules: course.modules.map((module) => ({
        ...module,
        lessons: module.lessons.map((lesson) => {
          const base = {
            id: lesson.id,
            moduleId: lesson.moduleId,
            title: lesson.title,
            type: lesson.type,
            duration: lesson.duration,
            position: lesson.position,
            isFree: lesson.isFree,
          };
          if (lesson.isFree) {
            const signed = this.cdn.signLessonMediaUrl(lesson.videoUrl);
            return {
              ...base,
              videoRenditions: lesson.videoRenditions,
              videoUrl: signed?.url ?? null,
              videoUrlExpiresAt: signed?.expiresAt ?? null,
              content: lesson.content,
              resourceUrl: lesson.resourceUrl,
            };
          }
          return base;
        }),
      })),
    } as T;
  }

  async getCategories() {
    const categories = await this.prisma.course.groupBy({
      by: ['category'],
      where: { status: CourseStatus.ACTIVE },
      _count: { category: true },
      orderBy: { _count: { category: 'desc' } },
    });
    return categories.map((c) => ({ name: c.category, count: c._count.category }));
  }

  async update(courseId: string, user: CourseActor, dto: UpdateCourseDto) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    this.assertCourseOwner(course, user);
    if (course.status === CourseStatus.ARCHIVED) {
      throw new ForbiddenException('Cannot update an archived course');
    }
    if (course.status === CourseStatus.ACTIVE && Object.keys(dto).length > 0) {
      throw new ForbiddenException(
        'ACTIVE courses cannot be updated directly. Content and price changes require an admin-approved revision.',
      );
    }

    const updated = await this.prisma.course.update({ where: { id: courseId }, data: dto });

    if (dto.price !== undefined) {
      await this.notifyWishlistersOfPriceDrop(
        courseId,
        course.title,
        Number(course.price),
        Number(dto.price),
      );
    }

    // Re-index if the course is active (search index should reflect changes)
    if (updated.status === CourseStatus.ACTIVE) {
      await this.indexCourseForSearch(updated.id);
    }

    await this.invalidateCourseCaches();
    return updated;
  }

  async updateStats(courseId: string, delta: { enrollments?: number; revenue?: number }) {
    const course = await this.findOne(courseId);
    return this.prisma.course.update({
      where: { id: courseId },
      data: {
        totalEnrollments: { increment: delta.enrollments ?? 0 },
        totalRevenue: { increment: delta.revenue ?? 0 },
      },
    });
  }

  // ----------------------------------------------------------
  // STATUS TRANSITIONS (issue #232)
  // ----------------------------------------------------------
  // Used by on-chain event sync and auto-moderation. Each transition keeps
  // the Meilisearch index and the Redis course-list caches in step with the
  // DB status: only ACTIVE courses are indexed.

  /**
   * Issue #331 — instructor/admin initiated status change.
   *
   * Allowed transitions:
   *  - ACTIVE → PAUSED             (owner or admin: unpublish / pause)
   *  - PAUSED → ACTIVE             (admin, or owner of a previously approved course)
   *  - DRAFT | PENDING | ACTIVE | PAUSED → ARCHIVED   (owner or admin)
   *  - ARCHIVED → PAUSED           (admin only: restore without relisting)
   *
   * ACTIVE courses are (re)indexed for search; every other status is removed
   * from the search index. Course list caches are always purged. Enrolled
   * students keep access to PAUSED/ARCHIVED courses via findOne().
   */
  async changeStatus(
    courseId: string,
    user: CourseActor,
    status: ManualCourseStatus,
    reason?: string,
    ipAddress?: string,
  ) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    this.assertCourseOwner(course, user);

    const isAdmin = user.role === UserRole.ADMIN;
    const from = course.status;

    if (from === status) {
      throw new BadRequestException(`Course is already ${status}`);
    }

    let allowed = false;
    switch (status) {
      case CourseStatus.PAUSED:
        allowed = from === CourseStatus.ACTIVE || (from === CourseStatus.ARCHIVED && isAdmin);
        break;
      case CourseStatus.ACTIVE:
        allowed = from === CourseStatus.PAUSED && (isAdmin || !!course.approvedAt);
        break;
      case CourseStatus.ARCHIVED:
        allowed = true;
        break;
    }

    if (!allowed) {
      throw new ForbiddenException(`Cannot change course status from ${from} to ${status}`);
    }

    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: { status },
    });

    if (status === CourseStatus.ACTIVE) {
      await this.indexCourseForSearch(courseId);
    } else {
      await this.removeCourseFromSearch(courseId);
    }
    await this.invalidateCourseCaches();

    if (isAdmin) {
      await this.prisma.adminAuditLog.create({
        data: {
          actorId: user.id,
          action:
            status === CourseStatus.ARCHIVED
              ? AuditAction.COURSE_ARCHIVED
              : status === CourseStatus.PAUSED
                ? AuditAction.COURSE_PAUSED
                : AuditAction.COURSE_APPROVED,
          targetType: AuditTargetType.COURSE,
          targetId: courseId,
          metadata: {
            courseTitle: course.title,
            instructorAddress: course.instructorAddress,
            from,
            to: status,
            ...(reason ? { reason } : {}),
          },
          ipAddress,
        },
      });
    }

    this.logger.log(`Course ${courseId}: ${from} → ${status} by ${user.id}`);
    return updated;
  }

  /** Marks a course ACTIVE, indexes it for search and purges list caches. */
  async approveCourse(courseId: string): Promise<boolean> {
    const { count } = await this.prisma.course.updateMany({
      where: { id: courseId },
      data: {
        status: CourseStatus.ACTIVE,
        approvedAt: new Date(),
        rejectionReason: null,
        rejectedAt: null,
      },
    });
    if (!count) {
      this.logger.warn(`approveCourse: course ${courseId} not found`);
      return false;
    }

    await this.indexCourseForSearch(courseId);
    await this.invalidateCourseCaches();
    this.logger.log(`Course ${courseId} → ACTIVE (indexed for search)`);
    return true;
  }

  /** Marks a course PAUSED, removes it from search and purges list caches. */
  async pauseCourse(courseId: string): Promise<boolean> {
    return this.delistCourse(courseId, CourseStatus.PAUSED);
  }

  /** Marks a course ARCHIVED, removes it from search and purges list caches. */
  async archiveCourse(courseId: string): Promise<boolean> {
    return this.delistCourse(courseId, CourseStatus.ARCHIVED);
  }

  private async delistCourse(courseId: string, status: CourseStatus): Promise<boolean> {
    const { count } = await this.prisma.course.updateMany({
      where: { id: courseId },
      data: { status },
    });
    if (!count) {
      this.logger.warn(`Cannot set course ${courseId} to ${status}: not found`);
      return false;
    }

    await this.removeCourseFromSearch(courseId);
    await this.invalidateCourseCaches();
    this.logger.log(`Course ${courseId} → ${status} (removed from search)`);
    return true;
  }

  // ----------------------------------------------------------
  // SEARCH INDEX HELPERS
  // ----------------------------------------------------------

  /** Removes a course from the search index; failures are logged, not thrown. */
  private async removeCourseFromSearch(courseId: string): Promise<void> {
    try {
      await this.searchService.removeCourse(courseId);
    } catch (err) {
      this.logger.error(
        `Failed to remove course ${courseId} from search index: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Builds a search document from the course in the database and
   * syncs it to the Meilisearch index.
   */
  private async indexCourseForSearch(courseId: string): Promise<void> {
    try {
      const course = await this.prisma.course.findUnique({
        where: { id: courseId },
        include: {
          instructor: { select: { name: true } },
        },
      });

      if (!course) {
        this.logger.warn(`Cannot index course ${courseId}: not found`);
        return;
      }

      const doc: CourseSearchDocument = {
        id: course.id,
        title: course.title,
        description: course.description ?? '',
        category: course.category,
        level: course.level,
        language: course.language,
        instructorAddress: course.instructorAddress,
        instructorName: course.instructor?.name ?? '',
        price: Number(course.price),
        avgRating: course.avgRating,
        totalEnrollments: course.totalEnrollments,
        totalReviews: course.totalReviews,
        thumbnailUrl: course.thumbnailUrl ?? '',
        status: course.status,
        lastIndexedAt: 0, // will be set by searchService.indexCourse
      };

      await this.searchService.indexCourse(doc);
    } catch (err) {
      this.logger.error(`Failed to index course ${courseId} for search: ${(err as Error).message}`);
    }
  }

  // ----------------------------------------------------------
  // COURSE PREREQUISITES (issue #24)
  // ----------------------------------------------------------

  /**
   * Lists the prerequisites configured for a course — public read used by
   * the catalog and by the enrollment pre-check feedback endpoint.
   */
  async getPrerequisites(courseId: string) {
    await this.findOne(courseId);
    // Prerequisites are set through PUT /courses/:id/prerequisites, whose DTO
    // caps the list; scoped to a single course.
    // eslint-disable-next-line no-restricted-syntax -- bounded: one course's prerequisite list
    const rows = await this.prisma.coursePrerequisite.findMany({
      where: { courseId },
      orderBy: { prerequisiteId: 'asc' },
      // SetPrerequisitesDto caps the list, so this never truncates (Issue #592).
      take: MAX_COURSE_PREREQUISITES,
      include: {
        prerequisite: {
          select: {
            id: true,
            title: true,
            category: true,
            level: true,
            thumbnailUrl: true,
            status: true,
            totalLessons: true,
          },
        },
      },
    });
    return rows.map((r) => r.prerequisite);
  }

  /**
   * Replaces the full prerequisite list of a course (PUT semantics).
   * Guards against self-reference, unknown IDs and cycles so that multiple
   * chains can coexist while the overall graph stays acyclic.
   */
  async setPrerequisites(courseId: string, user: CourseActor, dto: SetPrerequisitesDto) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    this.assertCourseOwner(course, user);

    const uniqueIds = [...new Set(dto.prerequisiteIds)];
    if (uniqueIds.includes(courseId)) {
      throw new ConflictException('A course cannot be its own prerequisite');
    }

    // Validate all supplied IDs exist before touching the DB.
    if (uniqueIds.length) {
      const found = await this.prisma.course.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true },
      });
      const foundIds = new Set(found.map((c) => c.id));
      const unknown = uniqueIds.filter((id) => !foundIds.has(id));
      if (unknown.length) {
        throw new BadRequestException(
          `Unknown prerequisite course IDs: ${unknown.join(', ')}`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.coursePrerequisite.deleteMany({ where: { courseId } });
      if (uniqueIds.length) {
        await tx.coursePrerequisite.createMany({
          data: uniqueIds.map((prerequisiteId) => ({ courseId, prerequisiteId })),
        });
      }

      // Build the full graph (all edges except the ones we just deleted for
      // this course, plus the new ones) and check for cycles.
      const otherEdges = await tx.coursePrerequisite.findMany({
        where: { courseId: { not: courseId } },
        select: { courseId: true, prerequisiteId: true },
      });
      const proposedEdges = uniqueIds.map((prerequisiteId) => ({
        courseId,
        prerequisiteId,
      }));
      const allEdges = [...otherEdges, ...proposedEdges];

      const cycle = this.findCycle(allEdges);
      if (cycle) {
        throw new ConflictException(
          `Circular prerequisite chain detected: ${cycle.join(' → ')}`,
        );
      }
    });

    this.logger.log(
      `Prerequisites for course ${courseId} replaced: [${uniqueIds.join(', ') || 'none'}]`,
    );
    return this.getPrerequisites(courseId);
  }

  async removePrerequisite(courseId: string, user: CourseActor, prerequisiteId: string) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    this.assertCourseOwner(course, user);

    const link = await this.prisma.coursePrerequisite.findUnique({
      where: {
        courseId_prerequisiteId: { courseId, prerequisiteId },
      },
    });
    if (!link) {
      throw new NotFoundException(`Course ${courseId} has no prerequisite ${prerequisiteId}`);
    }
    await this.prisma.coursePrerequisite.delete({ where: { id: link.id } });
    this.logger.log(`Prerequisite removed: ${prerequisiteId} ↛ ${courseId}`);
    return { message: 'Prerequisite removed successfully' };
  }

  /**
   * Issue #498 — returns paginated list of students enrolled in a course.
   * Accessible by the course instructor or an ADMIN.
   * Email/phone are excluded to respect student privacy.
   */
  async getStudentRoster(courseId: string, user: CourseActor, page = 1, limit = 20) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: { instructor: true },
    });
    if (!course) throw new NotFoundException(`Course ${courseId} not found`);
    this.assertCourseOwner(course, user);

    const [enrollments, total] = await this.prisma.$transaction([
      this.prisma.enrollment.findMany({
        where: { courseId },
        select: {
          id: true,
          enrolledAt: true,
          progressPercent: true,
          updatedAt: true,
          status: true,
          student: {
            select: {
              id: true,
              name: true,
              avatarUrl: true,
            },
          },
        },
        orderBy: { enrolledAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.enrollment.count({ where: { courseId } }),
    ]);

    const students = enrollments.map((e) => ({
      enrollmentId: e.id,
      studentId: e.student.id,
      name: e.student.name || 'Anonymous Student',
      avatarUrl: e.student.avatarUrl,
      enrolledAt: e.enrolledAt,
      progress: e.progressPercent,
      lastActivity: e.updatedAt,
      status: e.status,
    }));

    return {
      data: students,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Detects a directed cycle in the "course requires prerequisite" graph
   * using an iterative DFS with coloring. Returns the cycle path or null.
   */
  private findCycle(edges: Array<{ courseId: string; prerequisiteId: string }>): string[] | null {
    const adjacency = new Map<string, string[]>();
    for (const e of edges) {
      if (!adjacency.has(e.courseId)) adjacency.set(e.courseId, []);
      adjacency.get(e.courseId)!.push(e.prerequisiteId);
    }

    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map<string, number>();

    for (const start of adjacency.keys()) {
      if ((color.get(start) ?? WHITE) !== WHITE) continue;

      // stack holds nodes plus their current path index for backtracking
      const stack: Array<{ node: string; pathIndex: number }> = [{ node: start, pathIndex: 0 }];
      const path: string[] = [];

      while (stack.length) {
        const frame = stack[stack.length - 1];
        const neighbors = adjacency.get(frame.node) ?? [];

        if (frame.pathIndex === 0) {
          path.push(frame.node);
          color.set(frame.node, GRAY);
        }

        let advanced = false;
        while (frame.pathIndex < neighbors.length) {
          const next = neighbors[frame.pathIndex];
          frame.pathIndex += 1;
          const nextColor = color.get(next) ?? WHITE;

          if (nextColor === GRAY) {
            const from = path.indexOf(next);
            return [...path.slice(from), next];
          }
          if (nextColor === WHITE) {
            stack.push({ node: next, pathIndex: 0 });
            advanced = true;
            break;
          }
        }

        if (!advanced && frame.pathIndex >= neighbors.length) {
          color.set(frame.node, BLACK);
          path.pop();
          stack.pop();
        }
      }
    }
    return null;
  }

  // ----------------------------------------------------------
  // PLATFORM FEE MANAGEMENT (issue #242 — admin-only)
  // ----------------------------------------------------------

  /**
   * Admin-only: set the platform fee for a specific course.
   * Instructors cannot set this fee; it defaults from config or this method.
   *
   * Issue #476 — exposed as PATCH /courses/:id/platform-fee. The change and the
   * audit entry are written in one transaction so a fee is never changed
   * without a record of who changed it.
   */
  async setPlatformFee(
    courseId: string,
    feePercent: number,
    adminId: string,
    ipAddress?: string,
  ): Promise<{ id: string; platformFeePercent: number; previousPlatformFeePercent: number }> {
    if (!Number.isInteger(feePercent) || feePercent < 0 || feePercent > 100) {
      throw new BadRequestException('Platform fee must be a whole number between 0 and 100');
    }

    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      select: { id: true, title: true, platformFeePercent: true },
    });
    if (!course) throw new NotFoundException('Course not found');

    const previousPlatformFeePercent = course.platformFeePercent;

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.course.update({
        where: { id: courseId },
        data: { platformFeePercent: feePercent },
        select: { id: true, platformFeePercent: true },
      });

      await tx.adminAuditLog.create({
        data: {
          actorId: adminId,
          action: AuditAction.COURSE_PLATFORM_FEE_CHANGED,
          targetType: AuditTargetType.COURSE,
          targetId: courseId,
          metadata: {
            courseTitle: course.title,
            previousPlatformFeePercent,
            platformFeePercent: feePercent,
          },
          ipAddress,
        },
      });

      return result;
    });

    this.logger.log(
      `Course ${courseId} platform fee changed ${previousPlatformFeePercent}% -> ${feePercent}% by admin ${adminId}`,
    );
    await this.invalidateCourseCaches();
    return { ...updated, previousPlatformFeePercent };
  }
}
