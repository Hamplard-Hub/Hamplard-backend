import {
  Injectable,
  Logger,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EnrollmentStatus, LearningPath, LearningPathStatus, Prisma, UserRole } from '@prisma/client';
import { buildPaginationMeta, normalizePagination } from '../../common/dto/pagination.dto';
import { PathCertificatesService } from '../certificates/path-certificates.service';
import { CreatePathDto } from './dto/create-path.dto';
import { UpdatePathDto } from './dto/update-path.dto';

export interface PathActor {
  id: string;
  role: UserRole;
}

const QUERY_BATCH_SIZE = 500;

function* chunked<T>(items: T[], size = QUERY_BATCH_SIZE): Generator<T[]> {
  for (let offset = 0; offset < items.length; offset += size) {
    yield items.slice(offset, offset + size);
  }
}

@Injectable()
export class LearningPathsService {
  private readonly logger = new Logger(LearningPathsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pathCertificates: PathCertificatesService,
  ) {}

  // ----------------------------------------------------------
  // HELPERS
  // ----------------------------------------------------------

  /**
   * Converts a path title into a normalised URL-safe slug used as the
   * unique identifier — same scheme as tags.
   */
  private normalise(title: string): string {
    return title
      .trim()
      .toLowerCase()
      .replace(/[&/\\]+/g, '-')
      .replace(/[\s\W]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  private async findCoursePrerequisiteRows(
    where: Prisma.CoursePrerequisiteWhereInput,
  ) {
    const rows: { id: string; courseId: string; prerequisiteId: string }[] = [];
    let lastId: string | undefined;

    while (true) {
      const batch = await this.prisma.coursePrerequisite.findMany({
        where: { ...where, ...(lastId ? { id: { gt: lastId } } : {}) },
        orderBy: { id: 'asc' },
        select: { id: true, courseId: true, prerequisiteId: true },
        take: QUERY_BATCH_SIZE,
      });
      if (batch.length === 0) {
        break;
      }

      rows.push(...batch);
      lastId = batch[batch.length - 1].id;
      if (batch.length < QUERY_BATCH_SIZE) {
        break;
      }
    }

    return rows;
  }

  private async findPathOrThrow(id: string) {
    const path = await this.prisma.learningPath.findUnique({
      where: { id },
      include: {
        courses: {
          orderBy: { position: 'asc' },
          include: {
            course: {
              select: {
                id: true,
                title: true,
                category: true,
                level: true,
                thumbnailUrl: true,
                status: true,
                totalLessons: true,
                price: true,
              },
            },
          },
        },
      },
    });
    if (!path) throw new NotFoundException(`Learning path ${id} not found`);
    return path;
  }

  private async findPathForEdit(id: string, actor: PathActor) {
    const path = await this.prisma.learningPath.findUnique({
      where: { id },
      include: {
        createdBy: { select: { id: true, role: true } },
        courses: { orderBy: { position: 'asc' }, select: { courseId: true } },
      },
    });
    if (!path) throw new NotFoundException(`Learning path ${id} not found`);
    if (
      actor.role !== UserRole.ADMIN &&
      (actor.role !== UserRole.INSTRUCTOR ||
        path.createdById !== actor.id ||
        path.status !== LearningPathStatus.DRAFT)
    ) {
      throw new ForbiddenException('Instructors can edit only their own draft paths');
    }
    return path;
  }

  // An instructor edit and admin approval must not overwrite each other.
  private async savePath(path: LearningPath, data: Prisma.LearningPathUpdateInput) {
    const { id, status, updatedAt } = path;
    try {
      return await this.prisma.learningPath.update({
        where: { id, status, updatedAt },
        data,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new ConflictException('Learning path changed. Reload before continuing.');
      }
      throw error;
    }
  }

  /**
   * Validates an ordered course list for a path:
   *  - all IDs exist and refer to ACTIVE courses
   *  - no duplicates (first occurrence wins)
   *  - any prerequisite of a path course that is ALSO in the path must sit
   *    at an earlier position (issue #23: prerequisite completion order)
   */
  private async validateOrderedCourses(courseIds: string[], creator: PathActor) {
    const uniqueIds = [...new Set(courseIds)];
    const courses: { id: string; title: string; status: string; instructor: { id: string } }[] = [];
    for (const idBatch of chunked(uniqueIds)) {
      const batch = await this.prisma.course.findMany({
        where: { id: { in: idBatch } },
        select: { id: true, title: true, status: true, instructor: { select: { id: true } } },
        take: idBatch.length,
      });
      courses.push(...batch);
    }

    const foundIds = new Set(courses.map(({ id }) => id));
    const missing = uniqueIds.filter((id) => !foundIds.has(id));
    if (missing.length) {
      throw new NotFoundException(`Unknown course ID(s): ${missing.join(', ')}`);
    }

    if (creator.role !== UserRole.ADMIN && courses.some((c) => c.instructor.id !== creator.id)) {
      throw new ForbiddenException('All courses must belong to the instructor who created the path');
    }

    const nonActive = courses.filter((c) => c.status !== 'ACTIVE');
    if (nonActive.length) {
      throw new BadRequestException(
        `Only ACTIVE courses can be added to a path. Rejected: ${nonActive
          .map((c) => `"${c.title}" (${c.id}, ${c.status})`)
          .join(', ')}`,
      );
    }

    const positionOf = new Map(uniqueIds.map((id, i) => [id, i]));
    const rows: { courseId: string; prerequisiteId: string }[] = [];
    for (const courseIdBatch of chunked(uniqueIds)) {
      for (const prerequisiteIdBatch of chunked(uniqueIds)) {
        const batch = await this.findCoursePrerequisiteRows({
          courseId: { in: courseIdBatch },
          prerequisiteId: { in: prerequisiteIdBatch },
        });
        rows.push(...batch);
      }
    }

    const violations = rows.filter(
      (r) => (positionOf.get(r.prerequisiteId) ?? 0) > (positionOf.get(r.courseId) ?? 0),
    );
    if (violations.length) {
      const detail = violations
        .map((v) => `course ${v.prerequisiteId} must come before ${v.courseId}`)
        .join('; ');
      throw new BadRequestException(
        `Prerequisite order violated inside the path: ${detail}`,
      );
    }

    return uniqueIds;
  }

  // ----------------------------------------------------------
  // CREATE
  // ----------------------------------------------------------

  async create(actor: PathActor, dto: CreatePathDto) {
    if (actor.role !== UserRole.ADMIN && actor.role !== UserRole.INSTRUCTOR) {
      throw new ForbiddenException('Only admins and instructors can create learning paths');
    }
    const slug = this.normalise(dto.title);

    const conflict = await this.prisma.learningPath.findUnique({ where: { slug } });
    if (conflict) {
      throw new ConflictException(
        `A learning path titled "${conflict.title}" already exists (slug: "${slug}")`,
      );
    }

    let initialCourses: string[] = [];
    if (dto.courseIds?.length) {
      initialCourses = await this.validateOrderedCourses(dto.courseIds, actor);
    }

    const path = await this.prisma.$transaction(async (tx) => {
      const created = await tx.learningPath.create({
        data: {
          title: dto.title.trim(),
          slug,
          description: dto.description,
          thumbnailUrl: dto.thumbnailUrl,
          createdById: actor.id,
          status: LearningPathStatus.DRAFT,
        },
      });

      if (initialCourses.length) {
        await tx.learningPathCourse.createMany({
          data: initialCourses.map((courseId, position) => ({
            pathId: created.id,
            courseId,
            position,
          })),
        });
      }

      return created;
    });

    this.logger.log(`Learning path created: "${path.title}" (${path.id}) by ${actor.id}`);
    return this.findPathOrThrow(path.id);
  }

  // ----------------------------------------------------------
  // READ
  // ----------------------------------------------------------

  /**
   * Paginated listing. Students see PUBLISHED paths only; admins see all
   * statuses (optionally filtered by ?status=).
   */
  async findAll(
    query: { page?: number; limit?: number; search?: string; status?: LearningPathStatus },
    actor: PathActor,
  ) {
    const page = query.page ?? 1;
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 50);
    const skip = (page - 1) * limit;

    const where: Prisma.LearningPathWhereInput = {};
    if (actor.role === UserRole.ADMIN) {
      if (query.status) where.status = query.status;
    } else if (actor.role === UserRole.INSTRUCTOR && query.status === LearningPathStatus.DRAFT) {
      where.status = LearningPathStatus.DRAFT;
      where.createdById = actor.id;
    } else {
      where.status = LearningPathStatus.PUBLISHED;
    }
    if (query.search) {
      where.title = { contains: query.search, mode: 'insensitive' };
    }

    const [data, total] = await Promise.all([
      this.prisma.learningPath.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip,
        take: limit,
        include: { _count: { select: { courses: true } } },
      }),
      this.prisma.learningPath.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string, actor: PathActor) {
    const path = await this.findPathOrThrow(id);
    if (
      path.status !== LearningPathStatus.PUBLISHED &&
      actor.role !== UserRole.ADMIN &&
      !(actor.role === UserRole.INSTRUCTOR && path.createdById === actor.id)
    ) {
      throw new NotFoundException(`Learning path ${id} not found`);
    }
    return path;
  }

  /**
   * Issue #440 — path detail as served by the public GET /learning-paths/:id.
   * Non-admin and anonymous callers only see PUBLISHED paths; anything else is
   * reported as not found so draft and archived paths are not disclosed.
   */
  async findOneForViewer(id: string, isAdmin: boolean) {
    const path = await this.findPathOrThrow(id);
    if (!isAdmin && path.status !== LearningPathStatus.PUBLISHED) {
      throw new NotFoundException(`Learning path ${id} not found`);
    }
    return path;
  }

  // ----------------------------------------------------------
  // UPDATE
  // ----------------------------------------------------------

  async update(id: string, dto: UpdatePathDto, actor: PathActor) {
    const path = await this.findPathForEdit(id, actor);
    if (actor.role === UserRole.INSTRUCTOR && path.courses.length) {
      await this.validateOrderedCourses(path.courses.map((pc) => pc.courseId), actor);
    }

    let slug = path.slug;
    if (dto.title && dto.title.trim() !== path.title) {
      slug = this.normalise(dto.title);
      if (slug !== path.slug) {
        const conflict = await this.prisma.learningPath.findUnique({ where: { slug } });
        if (conflict) {
          throw new ConflictException(
            `A learning path titled "${conflict.title}" already exists (slug: "${slug}")`,
          );
        }
      }
    }

    const updated = await this.savePath(path, {
      ...(dto.title ? { title: dto.title.trim(), slug } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
      ...(dto.thumbnailUrl !== undefined ? { thumbnailUrl: dto.thumbnailUrl } : {}),
    });

    this.logger.log(`Learning path updated: ${updated.id}`);
    return updated;
  }

  // ----------------------------------------------------------
  // COURSE ORDERING — full replacement (curriculum builder)
  // ----------------------------------------------------------

  async replaceCourses(pathId: string, courseIds: string[], actor: PathActor) {
    const path = await this.findPathForEdit(pathId, actor);
    if (path.status === LearningPathStatus.ARCHIVED) {
      throw new BadRequestException('Cannot modify an ARCHIVED learning path');
    }
    const uniqueIds = await this.validateOrderedCourses(courseIds, path.createdBy);
    if (path.status === LearningPathStatus.PUBLISHED && uniqueIds.length < 2) {
      throw new BadRequestException('A published learning path needs at least 2 courses');
    }

    await this.savePath(path, {
      updatedAt: new Date(),
      courses: {
        deleteMany: {},
        createMany: { data: uniqueIds.map((courseId, position) => ({ courseId, position })) },
      },
    });

    this.logger.log(`Learning path ${pathId} curriculum replaced (${uniqueIds.length} courses)`);
    return this.findPathOrThrow(pathId);
  }

  // ----------------------------------------------------------
  // PUBLISHING STATUS
  // ----------------------------------------------------------

  async publish(id: string, actor: PathActor) {
    if (actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only admins can publish learning paths');
    }
    const path = await this.findPathForEdit(id, actor);
    if (path.status === LearningPathStatus.PUBLISHED) {
      throw new BadRequestException('Learning path is already published');
    }
    if (path.courses.length < 2) {
      throw new BadRequestException(
        'A learning path needs at least 2 courses before it can be published',
      );
    }

    // Re-check the positional invariant against current prerequisites —
    // admins may have added new prerequisite edges after the last edit.
    await this.validateOrderedCourses(path.courses.map((pc) => pc.courseId), path.createdBy);

    const published = await this.savePath(path, {
      status: LearningPathStatus.PUBLISHED,
      publishedAt: new Date(),
    });

    this.logger.log(`Learning path published: ${id}`);
    return published;
  }

  async unpublish(id: string) {
    const path = await this.findPathOrThrow(id);
    if (path.status !== LearningPathStatus.PUBLISHED) {
      throw new BadRequestException('Only PUBLISHED paths can be unpublished');
    }
    return this.prisma.learningPath.update({
      where: { id },
      data: { status: LearningPathStatus.DRAFT, publishedAt: null },
    });
  }

  // ----------------------------------------------------------
  // DELETE / ARCHIVE
  // ----------------------------------------------------------

  async remove(id: string) {
    const path = await this.findPathOrThrow(id);
    await this.prisma.learningPath.delete({ where: { id } });
    this.logger.log(`Learning path deleted: "${path.title}" (${id})`);
    return { message: `Learning path "${path.title}" deleted successfully` };
  }

  // ----------------------------------------------------------
  // STUDENT ENROLLMENT IN A PATH
  // ----------------------------------------------------------

  /**
   * Starts a path for a student. Idempotent: starting it again returns the same
   * enrollment. The certificate is issued right away when the student had
   * already completed every course.
   */
  async enroll(pathId: string, studentId: string) {
    const path = await this.prisma.learningPath.findUnique({
      where: { id: pathId },
      select: { status: true },
    });
    if (path?.status !== LearningPathStatus.PUBLISHED) {
      throw new NotFoundException(`Learning path ${pathId} not found`);
    }

    const enrollment = await this.prisma.learningPathEnrollment.upsert({
      where: { studentId_pathId: { studentId, pathId } },
      create: { studentId, pathId },
      update: {},
    });
    const certificate = await this.pathCertificates.issueIfCompleted(studentId, pathId);

    return {
      ...enrollment,
      completedAt: certificate?.issuedAt ?? null,
      certificate,
    };
  }

  /** The paths a student has started, newest first, with progress for each. */
  async findMine(studentId: string, requestedPage?: number, requestedLimit?: number) {
    const { page, limit, skip } = normalizePagination(requestedPage, requestedLimit);
    const where: Prisma.LearningPathEnrollmentWhereInput = { studentId };

    const [enrollments, total] = await Promise.all([
      this.prisma.learningPathEnrollment.findMany({
        where,
        orderBy: { enrolledAt: 'desc' },
        skip,
        take: limit,
        include: {
          path: {
            select: {
              id: true,
              title: true,
              slug: true,
              description: true,
              thumbnailUrl: true,
              status: true,
              courses: { select: { courseId: true } },
              certificates: {
                where: { studentId },
                select: { id: true, issuedAt: true },
              },
            },
          },
        },
      }),
      this.prisma.learningPathEnrollment.count({ where }),
    ]);

    const courseIds = [
      ...new Set(enrollments.flatMap((e) => e.path.courses.map((c) => c.courseId))),
    ];
    const completedIds = new Set<string>();
    for (const courseIdBatch of chunked(courseIds)) {
      const completed = await this.prisma.enrollment.findMany({
        where: {
          studentId,
          courseId: { in: courseIdBatch },
          status: EnrollmentStatus.COMPLETED,
        },
        select: { courseId: true },
        take: courseIdBatch.length,
      });
      for (const enrollment of completed) {
        completedIds.add(enrollment.courseId);
      }
    }

    const data = enrollments.map(({ enrolledAt, completedAt, path }) => {
      const { courses, certificates, ...details } = path;
      const completedCount = courses.filter((c) => completedIds.has(c.courseId)).length;
      return {
        path: details,
        enrolledAt,
        completedAt,
        totalCourses: courses.length,
        completedCount,
        percentComplete: courses.length
          ? Math.round((completedCount / courses.length) * 100)
          : 0,
        certificate: certificates[0] ?? null,
      };
    });

    return { data, meta: buildPaginationMeta(total, page, limit) };
  }

  // ----------------------------------------------------------
  // STUDENT PROGRESS ACROSS THE PATH
  // ----------------------------------------------------------

  /**
   * Per-course status for one student across a published path:
   * enrollment state, per-course %, whether prerequisites are satisfied,
   * plus aggregate stats and the next course they can take.
   */
  async getPathProgress(pathId: string, studentId: string) {
    const path = await this.findPathOrThrow(pathId);
    if (
      path.status !== LearningPathStatus.PUBLISHED &&
      path.createdById !== studentId
    ) {
      throw new NotFoundException(`Learning path ${pathId} not found`);
    }
    if (!path.courses.length) {
      throw new BadRequestException('This learning path has no courses yet');
    }

    const courseIds = path.courses.map((pc) => pc.courseId);

    const enrollments: {
      courseId: string;
      status: EnrollmentStatus;
      progressPercent: number;
      enrolledAt: Date;
      completedAt: Date | null;
    }[] = [];
    const prereqRows: { courseId: string; prerequisiteId: string }[] = [];
    for (const courseIdBatch of chunked(courseIds)) {
      const [enrollmentBatch, prerequisiteBatch] = await Promise.all([
        this.prisma.enrollment.findMany({
          where: { studentId, courseId: { in: courseIdBatch } },
          select: {
            courseId: true,
            status: true,
            progressPercent: true,
            enrolledAt: true,
            completedAt: true,
          },
          take: courseIdBatch.length,
        }),
        this.findCoursePrerequisiteRows({ courseId: { in: courseIdBatch } }),
      ]);
      enrollments.push(...enrollmentBatch);
      prereqRows.push(...prerequisiteBatch);
    }

    const byCourse = new Map(enrollments.map((e) => [e.courseId, e]));
    const completedCourseIds = new Set(
      enrollments.filter((e) => e.status === 'COMPLETED').map((e) => e.courseId),
    );

    let nextAvailableCourseId: string | null = null;

    const courses = path.courses.map((pc, index) => {
      const enrollment = byCourse.get(pc.courseId) ?? null;

      const pendingPrereqIds = prereqRows
        .filter((r) => r.courseId === pc.courseId)
        .map((r) => r.prerequisiteId);
      const missingPrerequisiteIds = pendingPrereqIds.filter(
        (pid) => !completedCourseIds.has(pid),
      );

      // Positional fallback: the first not-completed course in path order
      // becomes "next" once every earlier step is done or skipped-over is
      // impossible (enrollment gate enforces sequence).
      const earlierIncomplete = path.courses
        .slice(0, index)
        .some((prev) => !completedCourseIds.has(prev.courseId));

      const available =
        missingPrerequisiteIds.length === 0 && !earlierIncomplete && !enrollment;
      if (available && nextAvailableCourseId === null) {
        nextAvailableCourseId = pc.courseId;
      }

      return {
        courseId: pc.courseId,
        title: pc.course.title,
        thumbnailUrl: pc.course.thumbnailUrl,
        position: pc.position,
        enrolled: !!enrollment,
        enrollmentStatus: enrollment?.status ?? null,
        progressPercent: enrollment?.progressPercent ?? 0,
        completed: enrollment?.status === 'COMPLETED',
        missingPrerequisiteIds,
      };
    });

    // Fallback: strictly-prerequisite-gated "available" only applies before
    // first enrollment — mid-path students should still see their next step.
    let finalNextCourseId = nextAvailableCourseId;
    if (!finalNextCourseId) {
      const firstUnfinished = courses.find((c) => !c.completed);
      finalNextCourseId = firstUnfinished?.courseId ?? null;
    }

    const completedCount = courses.filter((c) => c.completed).length;

    return {
      path: {
        id: path.id,
        title: path.title,
        slug: path.slug,
        description: path.description,
        thumbnailUrl: path.thumbnailUrl,
        status: path.status,
      },
      summary: {
        totalCourses: courses.length,
        completedCount,
        percentComplete: Math.round((completedCount / courses.length) * 100),
        enrolledCount: courses.filter((c) => c.enrolled).length,
        nextAvailableCourseId: finalNextCourseId,
      },
      courses,
    };
  }
}
