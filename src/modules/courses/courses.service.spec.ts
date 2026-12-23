import { Test, TestingModule } from '@nestjs/testing';
import { CoursesService } from './courses.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { FeeCalculatorService } from '../billing/fee-calculator.service';
import { SearchService } from '../search/search.service';
import { CacheService } from '../../common/cache/cache.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CdnService } from '../uploads/cdn.service';
import { ConfigService } from '@nestjs/config';
import { CourseStatus, NotificationType, UserRole } from '@prisma/client';

const mockPrisma = {
  course: {
    findUnique: jest.fn(),
    findMany:   jest.fn(),
    count:      jest.fn(),
    create:     jest.fn(),
    update:     jest.fn(),
    updateMany: jest.fn(),
    groupBy:    jest.fn(),
  },
  user: {
    findUnique: jest.fn(),
  },
  wishlistItem: {
    findMany: jest.fn(),
  },
  coursePrerequisite: {
    findMany:   jest.fn(),
    findUnique: jest.fn(),
    delete:     jest.fn(),
    deleteMany: jest.fn(),
    createMany: jest.fn(),
  },
  enrollment: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
  adminAuditLog: {
    create: jest.fn().mockResolvedValue({}),
  },
  $getTransactionClient: jest.fn(),
  $transaction: jest.fn(),
};

// Request users as attached by JwtStrategy (issue #241)
const OWNER    = { id: 'instructor-id', stellarAddress: 'GABC',  role: UserRole.INSTRUCTOR };
const NON_OWNER = { id: 'intruder-id',  stellarAddress: 'GXYZ',  role: UserRole.INSTRUCTOR };
const ADMIN    = { id: 'admin-id',      stellarAddress: 'GADMIN', role: UserRole.ADMIN };

const mockNotifications = {
  notifyUser: jest.fn().mockResolvedValue({}),
  notifyAdmins: jest.fn().mockResolvedValue([]),
};

const mockSearchService = {
  indexCourse: jest.fn().mockResolvedValue(undefined),
  removeCourse: jest.fn().mockResolvedValue(undefined),
  bulkIndexCourses: jest.fn().mockResolvedValue(undefined),
  getIndexFreshness: jest.fn().mockResolvedValue(0),
  search: jest.fn().mockResolvedValue({
    hits: [], estimatedTotalHits: 0, page: 1, limit: 20, totalPages: 0, query: '', processingTimeMs: 0,
  }),
};

// In-memory stand-in so the spec never opens a Redis connection.
const mockCache = {
  buildKey: jest.fn((ns: string) => `cache:${ns} `),
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn().mockResolvedValue(undefined),
  del: jest.fn().mockResolvedValue(undefined),
  invalidateNamespace: jest.fn().mockResolvedValue(undefined),
};

const MOCK_COURSE = {
  id:                'COURSE-TAILORING-001',
  instructorAddress: 'GABC',
  title:             'Professional Tailoring',
  category:          'Tailoring',
  level:             'Beginner',
  price:             50,
  platformFeePercent:20,
  status:            CourseStatus.ACTIVE,
  totalEnrollments:  0,
  totalRevenue:      0,
  createdAt:         new Date(),
  updatedAt:         new Date(),
  instructorId:       'instructor-id',
};

const PAID_LESSON = {
  id:          'lesson-paid',
  title:       'Paid Lesson',
  type:        'VIDEO',
  duration:     600,
  isFree:      false,
  videoUrl:    'https://example.com/paid.mp4',
  content:     'Secret paid content',
  resourceUrl: 'https://example.com/paid.pdf',
  order:       1,
  moduleId:    'module-1',
};

const FREE_LESSON = {
  id:          'lesson-free',
  title:       'Free Lesson',
  type:        'VIDEO',
  duration:     120,
  isFree:      true,
  videoUrl:    'https://example.com/free.mp4',
  content:     'Free preview content',
  resourceUrl: null,
  order:       1,
  moduleId:    'module-1',
};

describe('CoursesService', () => {
  let service: CoursesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CoursesService,
        { provide: PrismaService,       useValue: mockPrisma },
        { provide: NotificationsService, useValue: mockNotifications },
        { provide: SearchService, useValue: mockSearchService },
        { provide: CacheService, useValue: mockCache },
        { provide: ConfigService, useValue: { get: jest.fn(() => 20) } },
        FeeCalculatorService,
        {
          provide: CdnService,
          // External (non-upload-store) URLs are returned unchanged, as in CdnService.
          useValue: {
            signLessonMediaUrl: jest.fn((url?: string | null) =>
              url ? { url, expiresAt: null } : null),
          },
        },
        {
          provide: StellarService,
          // Contract reads return null (unmapped) unless a test overrides it.
          useValue: { getCourseCapacityOnChain: jest.fn().mockResolvedValue(null) },
        },
      ],
    }).compile();

    service = module.get<CoursesService>(CoursesService);
    jest.clearAllMocks();
  });

  // -------------------------------------------------
  // CREATE
  // -------------------------------------------------

  describe('create()', () => {
    const dto = {
      courseId:    'COURSE-TAILORING-001',
      title:       'Professional Tailoring',
      category:    'Tailoring',
      price:       50,
      description: 'Learn tailoring from scratch',
    };

    it('creates a course draft successfully', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(null);
      mockPrisma.course.create.mockResolvedValue({
        ...MOCK_COURSE,
        status: CourseStatus.DRAFT,
      });

      const result = await service.create('instructor-id', 'GABC', dto as any);
      expect(result.status).toBe(CourseStatus.DRAFT);
      expect(mockPrisma.course.create).toHaveBeenCalledTimes(1);
    });

    it('throws ConflictException if course ID already exists', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(MOCK_COURSE);
      await expect(service.create('instructor-id', 'GABC', dto as any))
        .rejects.toThrow(ConflictException);
    });
  });

  // -------------------------------------------------
  // APPROVE
  // -------------------------------------------------

  describe('approve()', () => {
    it('approves a pending course and notifies instructor', async () => {
      const pendingCourse = {
        ...MOCK_COURSE,
        status: CourseStatus.PENDING,
        modules: [],
        _count: { enrollments: 0 },
        instructor: { name: 'John', stellarAddress: 'GABC', avatarUrl: null, bio: null },
      };
      mockPrisma.course.findUnique.mockResolvedValue(pendingCourse);
      mockPrisma.course.update.mockResolvedValue({ ...pendingCourse, status: CourseStatus.ACTIVE });
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1', email: 'instructor@test.com' });

      const result = await service.approve('COURSE-TAILORING-001', 'admin-id');
      expect(result.status).toBe(CourseStatus.ACTIVE);
      expect(mockNotifications.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('throws ForbiddenException if course is not pending', async () => {
      const activeCourse = {
        ...MOCK_COURSE,
        status: CourseStatus.ACTIVE,
        modules: [],
        _count: { enrollments: 0 },
        instructor: { name: 'John', stellarAddress: 'GABC', avatarUrl: null, bio: null },
      };
      mockPrisma.course.findUnique.mockResolvedValue(activeCourse);
      await expect(service.approve('COURSE-TAILORING-001', 'admin-id'))
        .rejects.toThrow(ForbiddenException);
    });
  });

  // -------------------------------------------------
  // REJECT
  // -------------------------------------------------

  describe('reject()', () => {
    it('rejects a pending course and reverts to DRAFT', async () => {
      const pendingCourse = {
        ...MOCK_COURSE,
        status: CourseStatus.PENDING,
        modules: [],
        _count: { enrollments: 0 },
        instructor: { name: 'John', stellarAddress: 'GABC', avatarUrl: null, bio: null },
      };
      mockPrisma.course.findUnique.mockResolvedValue(pendingCourse);
      mockPrisma.course.update.mockResolvedValue({ ...pendingCourse, status: CourseStatus.DRAFT });
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1', email: 'inst@test.com' });

      const result = await service.reject('COURSE-TAILORING-001', 'admin-id', 'Missing intro video');
      expect(result.status).toBe(CourseStatus.DRAFT);
      expect(mockNotifications.notifyUser).toHaveBeenCalledWith(
        'user-1',
        'COURSE_REJECTED',
        expect.any(String),
        expect.stringContaining('Missing intro video'),
        expect.any(Object),
      );
    });
  });

  // -------------------------------------------------
  // REJECTION FEEDBACK PERSISTENCE (issue #444)
  // -------------------------------------------------

  describe('rejection feedback persistence (issue #444)', () => {
    const REASON = 'Missing intro video and module 2 is empty';
    const withCurriculum = (overrides: Record<string, unknown>) => ({
      ...MOCK_COURSE,
      modules: [],
      _count: { enrollments: 0 },
      instructor: { id: 'instructor-id', name: 'John', stellarAddress: 'GABC', avatarUrl: null, bio: null },
      ...overrides,
    });

    it('persists rejectionReason and rejectedAt alongside the DRAFT transition', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(withCurriculum({ status: CourseStatus.PENDING }));
      mockPrisma.course.update.mockImplementation(async ({ data }: any) =>
        withCurriculum({ ...data }),
      );
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });

      const before = Date.now();
      const result = await service.reject(MOCK_COURSE.id, 'admin-id', REASON);

      expect(mockPrisma.course.update).toHaveBeenCalledWith({
        where: { id: MOCK_COURSE.id },
        data: { status: CourseStatus.DRAFT, rejectionReason: REASON, rejectedAt: expect.any(Date) },
      });
      const { rejectedAt } = mockPrisma.course.update.mock.calls[0][0].data;
      expect(rejectedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(rejectedAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(result.rejectionReason).toBe(REASON);
    });

    it('still notifies the instructor with the reason and writes the audit log', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(withCurriculum({ status: CourseStatus.PENDING }));
      mockPrisma.course.update.mockResolvedValue(withCurriculum({ status: CourseStatus.DRAFT }));
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });

      await service.reject(MOCK_COURSE.id, 'admin-id', REASON);

      expect(mockNotifications.notifyUser).toHaveBeenCalledWith(
        'user-1',
        'COURSE_REJECTED',
        'Course review feedback',
        `Your course "${MOCK_COURSE.title}" needs some changes before approval. Reason: ${REASON}`,
        { courseId: MOCK_COURSE.id, reason: REASON },
      );
      expect(mockPrisma.adminAuditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'COURSE_REJECTED',
          targetId: MOCK_COURSE.id,
          metadata: expect.objectContaining({ reason: REASON }),
        }),
      });
    });

    it('does not persist anything when the course is not PENDING', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(withCurriculum({ status: CourseStatus.DRAFT }));

      await expect(service.reject(MOCK_COURSE.id, 'admin-id', REASON)).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.course.update).not.toHaveBeenCalled();
      expect(mockNotifications.notifyUser).not.toHaveBeenCalled();
    });

    it('exposes the reason to the owning instructor through course detail', async () => {
      const rejectedAt = new Date('2026-11-20T10:00:00Z');
      mockPrisma.course.findUnique.mockResolvedValue(
        withCurriculum({ status: CourseStatus.DRAFT, rejectionReason: REASON, rejectedAt }),
      );

      const detail: any = await service.findOneForViewer(MOCK_COURSE.id, 'instructor-id', UserRole.INSTRUCTOR);

      expect(detail.rejectionReason).toBe(REASON);
      expect(detail.rejectedAt).toEqual(rejectedAt);
    });

    it('hides a rejected (DRAFT) course — and its feedback — from other users', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(
        withCurriculum({ status: CourseStatus.DRAFT, rejectionReason: REASON, rejectedAt: new Date() }),
      );

      await expect(
        service.findOneForViewer(MOCK_COURSE.id, 'someone-else', UserRole.STUDENT),
      ).rejects.toThrow(NotFoundException);
      await expect(service.findOneForViewer(MOCK_COURSE.id)).rejects.toThrow(NotFoundException);
    });

    it('clears rejectionReason and rejectedAt when the instructor resubmits', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(
        withCurriculum({ status: CourseStatus.DRAFT, rejectionReason: REASON, rejectedAt: new Date() }),
      );
      mockPrisma.course.update.mockImplementation(async ({ data }: any) => withCurriculum({ ...data }));

      const result: any = await service.submitForReview(MOCK_COURSE.id, OWNER, 'tx-hash');

      expect(mockPrisma.course.update).toHaveBeenCalledWith({
        where: { id: MOCK_COURSE.id },
        data: {
          status: CourseStatus.PENDING,
          txHash: 'tx-hash',
          rejectionReason: null,
          rejectedAt: null,
        },
      });
      expect(result.rejectionReason).toBeNull();
      expect(result.rejectedAt).toBeNull();
    });

    it('clears stale rejection fields on approval so they are never published', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(withCurriculum({ status: CourseStatus.PENDING }));
      mockPrisma.course.update.mockResolvedValue(withCurriculum({ status: CourseStatus.ACTIVE }));
      mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });

      await service.approve(MOCK_COURSE.id, 'admin-id');

      expect(mockPrisma.course.update).toHaveBeenCalledWith({
        where: { id: MOCK_COURSE.id },
        data: expect.objectContaining({
          status: CourseStatus.ACTIVE,
          rejectionReason: null,
          rejectedAt: null,
        }),
      });
    });

    it('does not let instructors set rejection fields through update()', async () => {
      // UpdateCourseDto has no rejection fields; the global ValidationPipe
      // (whitelist + forbidNonWhitelisted) rejects them before reaching here.
      const { UpdateCourseDto } = await import('./dto/update-course.dto');
      const { ValidationPipe } = await import('@nestjs/common');
      const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

      await expect(
        pipe.transform({ title: 'x', rejectionReason: null }, { type: 'body', metatype: UpdateCourseDto }),
      ).rejects.toThrow();
    });
  });

  // -------------------------------------------------
  // FIND ONE
  // -------------------------------------------------

  describe('findOne()', () => {
  const activeCourseWithCurriculum = () => ({
    ...MOCK_COURSE,
    modules: [
      {
        id: 'module-1',
        title: 'Introduction',
        order: 1,
        lessons: [{ ...FREE_LESSON }, { ...PAID_LESSON }],
      },
    ],
    _count: { enrollments: 5 },
    instructor: { name: 'John', stellarAddress: 'GABC', avatarUrl: null, bio: null },
  });

  it('returns course when found for owner', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(activeCourseWithCurriculum());

    const result = await service.findOne('COURSE-TAILORING-001', {
      userId: 'instructor-id',
      role: 'INSTRUCTOR',
    });
    expect(result.id).toBe('COURSE-TAILORING-001');
    expect(result._count.enrollments).toBe(5);
    // Owner sees full lesson content.
    const paid = result.modules[0].lessons[1] as any;
    expect(paid.videoUrl).toBe(PAID_LESSON.videoUrl);
    expect(paid.content).toBe(PAID_LESSON.content);
  });

  it('returns full view for admins', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(activeCourseWithCurriculum());

    const result = await service.findOne('COURSE-TAILORING-001', {
      userId: 'admin-id',
      role: 'ADMIN',
    });
    const paid = result.modules[0].lessons[1] as any;
    expect(paid.videoUrl).toBe(PAID_LESSON.videoUrl);
  });

  it('strips paid content for anonymous callers but keeps free content', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(activeCourseWithCurriculum());

    const result = await service.findOne('COURSE-TAILORING-001');
    const lessons = result.modules[0].lessons as any[];
    const free = lessons.find((l) => l.id === 'lesson-free');
    const paid = lessons.find((l) => l.id === 'lesson-paid');

    expect(free.content).toBe(FREE_LESSON.content);
    expect(free.videoUrl).toBe(FREE_LESSON.videoUrl);
    expect(paid.videoUrl).toBeUndefined();
    expect(paid.content).toBeUndefined();
    expect(paid.resourceUrl).toBeUndefined();
    // Outline metadata is still present.
    expect(paid.title).toBe(PAID_LESSON.title);
    expect(paid.type).toBe(PAID_LESSON.type);
    expect(paid.duration).toBe(PAID_LESSON.duration);
    expect(paid.isFree).toBe(false);
  });

  it('returns full content for enrolled callers', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(activeCourseWithCurriculum());
    // Enrollment record uses studentId (not userId) per the Prisma schema fix.
    mockPrisma.enrollment.findFirst.mockResolvedValue({ id: 'enroll-1', studentId: 'student-1' });

    const result = await service.findOne('COURSE-TAILORING-001', {
      userId: 'student-1',
      role: 'STUDENT',
    });
    const paid = result.modules[0].lessons[1] as any;
    // Issue #335: paid videos are only issued (signed) via GET /lessons/:id after the drip check.
    expect(paid.videoUrl).toBeUndefined();
    expect(paid.content).toBe(PAID_LESSON.content);
  });

  it('strips paid content for a non-enrolled student (enrollment.findFirst returns null)', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(activeCourseWithCurriculum());
    // No enrollment record — simulates a student who has NOT purchased the course.
    mockPrisma.enrollment.findFirst.mockResolvedValue(null);

    const result = await service.findOne('COURSE-TAILORING-001', {
      userId: 'non-enrolled-student',
      role: 'STUDENT',
    });
    const lessons = result.modules[0].lessons as any[];
    const paid = lessons.find((l: any) => l.id === 'lesson-paid');
    // Paid content must be stripped.
    expect(paid.videoUrl).toBeUndefined();
    expect(paid.content).toBeUndefined();
    // Outline metadata is still present.
    expect(paid.title).toBe(PAID_LESSON.title);
    expect(paid.isFree).toBe(false);
  });

  it('queries enrollment using studentId (not userId) and filters to ACTIVE/COMPLETED', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(activeCourseWithCurriculum());
    mockPrisma.enrollment.findFirst.mockResolvedValue({ id: 'enroll-1', studentId: 'student-1' });

    await service.findOne('COURSE-TAILORING-001', { userId: 'student-1' });

    expect(mockPrisma.enrollment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          studentId: 'student-1',
          status: { in: ['ACTIVE', 'COMPLETED'] },
        }),
      }),
    );
  });

  it('throws NotFoundException when course not found', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(null);
    await expect(service.findOne('MISSING')).rejects.toThrow(NotFoundException);
  });

  it('throws NotFoundException for DRAFT courses to anonymous callers', async () => {
    mockPrisma.course.findUnique.mockResolvedValue({
      ...activeCourseWithCurriculum(),
      status: CourseStatus.DRAFT,
    });
    await expect(service.findOne('COURSE-TAILORING-001')).rejects.toThrow(NotFoundException);
  });

  it('throws NotFoundException for PENDING courses to non-owners', async () => {
    mockPrisma.course.findUnique.mockResolvedValue({
      ...activeCourseWithCurriculum(),
      status: CourseStatus.PENDING,
    });
    await expect(service.findOne('COURSE-TAILORING-001', {
      userId: 'someone-else',
      role: 'STUDENT',
    })).rejects.toThrow(NotFoundException);
  });

  it('returns full view for the owner of a non-ACTIVe course', async () => {
    mockPrisma.course.findUnique.mockResolvedValue({
      ...activeCourseWithCurriculum(),
      status: CourseStatus.DRAFT,
    });
    const result = await service.findOne('COURSE-TAILORING-001', {
      userId: 'instructor-id',
      role: 'INSTRUCTOR',
    });
    expect(result.status).toBe(CourseStatus.DRAFT);
  });
});

  // -------------------------------------------------
  // FIND ALL
  // -------------------------------------------------

  describe('findAll()', () => {
    it('returns paginated active courses', async () => {
      const mockCourses = [MOCK_COURSE];
      mockPrisma.$transaction.mockResolvedValue([mockCourses, 1]);

      const result = await service.findAll({ status: CourseStatus.ACTIVE });
      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
    });

    it('applies category filter', async () => {
      mockPrisma.$transaction.mockResolvedValue([[MOCK_COURSE], 1]);

      const result = await service.findAll({ category: 'Tailoring' });
      expect(result.data).toHaveLength(1);
    });
    it('keeps newest-first ordering with an id tiebreaker by default', async () => {
      mockPrisma.$transaction.mockResolvedValue([[], 0]);
      await service.findAll({ status: CourseStatus.ACTIVE });
      expect(mockPrisma.course.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      );
    });
  });

  // -------------------------------------------------
  // ADMIN PENDING QUEUE PAGINATION (issue #445)
  // -------------------------------------------------

  describe('findAll() — admin pending queue (issue #445)', () => {
    // 45 PENDING courses (several sharing a createdAt) plus noise in other statuses.
    const base = Date.UTC(2026, 0, 1);
    const dataset = [
      ...Array.from({ length: 45 }, (_, i) => ({
        id: `PENDING-${String(i).padStart(3, '0')}`,
        status: CourseStatus.PENDING,
        // every 3 courses share a timestamp → exercises the id tiebreaker
        createdAt: new Date(base + Math.floor(i / 3) * 60_000),
      })),
      ...[CourseStatus.ACTIVE, CourseStatus.DRAFT, CourseStatus.ARCHIVED].map((status, i) => ({
        id: `OTHER-${i}`,
        status,
        createdAt: new Date(base - 1_000_000),
      })),
    ];

    /** Minimal Prisma emulation honouring where.status, orderBy[], skip and take. */
    const applyQuery = (args: any) => {
      const rows = dataset.filter((c) => !args.where?.status || c.status === args.where.status);
      const sorted = [...rows].sort((a: any, b: any) => {
        for (const clause of args.orderBy ?? []) {
          const [field, dir] = Object.entries(clause)[0] as [string, 'asc' | 'desc'];
          const av = a[field] instanceof Date ? a[field].getTime() : a[field];
          const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
          if (av < bv) return dir === 'asc' ? -1 : 1;
          if (av > bv) return dir === 'asc' ? 1 : -1;
        }
        return 0;
      });
      return sorted.slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? sorted.length));
    };

    beforeEach(() => {
      mockPrisma.course.findMany.mockImplementation(async (args: any) => applyQuery(args));
      mockPrisma.course.count.mockImplementation(
        async (args: any) => dataset.filter((c) => c.status === args.where.status).length,
      );
      mockPrisma.$transaction.mockImplementation(async (ops: Promise<unknown>[]) => Promise.all(ops));
    });

    afterEach(() => {
      mockPrisma.course.findMany.mockReset();
      mockPrisma.course.count.mockReset();
      mockPrisma.$transaction.mockReset();
    });

    const pendingPage = (page: number, limit = 20) =>
      service.findAll({ status: CourseStatus.PENDING, page, limit, sortOrder: 'asc' });

    it('orders oldest first with a deterministic id tiebreaker', async () => {
      await pendingPage(1);
      expect(mockPrisma.course.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: CourseStatus.PENDING },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 20,
        }),
      );
    });

    it('returns correct pagination meta for more than 20 pending courses', async () => {
      const page1 = await pendingPage(1);
      expect(page1.meta).toEqual({ total: 45, page: 1, limit: 20, totalPages: 3 });

      const page3 = await pendingPage(3);
      expect(page3.meta).toEqual({ total: 45, page: 3, limit: 20, totalPages: 3 });
      expect(page3.data).toHaveLength(5);
    });

    it('walks every page without duplicates or omissions, oldest first', async () => {
      const seen: any[] = [];
      for (let page = 1; page <= 3; page++) {
        const { data } = await pendingPage(page);
        seen.push(...data);
      }

      const ids = seen.map((c) => c.id);
      expect(ids).toHaveLength(45);
      expect(new Set(ids).size).toBe(45);
      expect(ids).toEqual(
        dataset.filter((c) => c.status === CourseStatus.PENDING).map((c) => c.id),
      );
      // non-decreasing createdAt across page boundaries
      for (let i = 1; i < seen.length; i++) {
        expect(seen[i].createdAt.getTime()).toBeGreaterThanOrEqual(seen[i - 1].createdAt.getTime());
      }
    });

    it('never leaks non-PENDING courses into the queue', async () => {
      for (let page = 1; page <= 3; page++) {
        const { data } = await pendingPage(page);
        expect(data.every((c: any) => c.status === CourseStatus.PENDING)).toBe(true);
      }
    });

    it('returns an empty page past the end', async () => {
      const { data, meta } = await pendingPage(4);
      expect(data).toEqual([]);
      expect(meta.total).toBe(45);
    });
  });

// ----------------------------------------------------------
// STATUS TRANSITIONS — search index + cache sync (issue #232)
// ----------------------------------------------------------

describe('CoursesService status transitions (issue #232)', () => {
  let service: CoursesService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CoursesService(
      mockPrisma as any,
      mockNotifications as any,
      {} as any,
      mockSearchService as any,
      mockCache as any,
      { get: jest.fn(() => 20) } as any,
      {} as any,
      { getCourseCapacityOnChain: jest.fn().mockResolvedValue(null) } as any,
    );
  });

  const expectCachesInvalidated = () => {
    expect(mockCache.invalidateNamespace).toHaveBeenCalledWith('courses:list');
    expect(mockCache.invalidateNamespace).toHaveBeenCalledWith('courses:categories');
  };

  describe('approveCourse()', () => {
    it('sets ACTIVE, indexes the course in Meilisearch and invalidates caches', async () => {
      mockPrisma.course.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.course.findUnique.mockResolvedValue({
        ...MOCK_COURSE,
        description: 'Learn tailoring',
        language: 'English',
        avgRating: 0,
        totalReviews: 0,
        thumbnailUrl: null,
        instructor: { name: 'John' },
      });

      await expect(service.approveCourse(MOCK_COURSE.id)).resolves.toBe(true);

      expect(mockPrisma.course.updateMany).toHaveBeenCalledWith({
        where: { id: MOCK_COURSE.id },
        data: expect.objectContaining({
          status: CourseStatus.ACTIVE,
          approvedAt: expect.any(Date),
          rejectionReason: null,
          rejectedAt: null,
        }),
      });
      expect(mockSearchService.indexCourse).toHaveBeenCalledWith(
        expect.objectContaining({ id: MOCK_COURSE.id, status: CourseStatus.ACTIVE }),
      );
      expect(mockSearchService.removeCourse).not.toHaveBeenCalled();
      expectCachesInvalidated();
    });

    it('returns false and touches neither search nor cache when the course is unknown', async () => {
      mockPrisma.course.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.approveCourse('MISSING')).resolves.toBe(false);

      expect(mockSearchService.indexCourse).not.toHaveBeenCalled();
      expect(mockCache.invalidateNamespace).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['pauseCourse', CourseStatus.PAUSED],
    ['archiveCourse', CourseStatus.ARCHIVED],
  ] as const)('%s()', (method, status) => {
    it(`sets ${status}, removes the course from Meilisearch and invalidates caches`, async () => {
      mockPrisma.course.updateMany.mockResolvedValue({ count: 1 });

      await expect(service[method](MOCK_COURSE.id)).resolves.toBe(true);

      expect(mockPrisma.course.updateMany).toHaveBeenCalledWith({
        where: { id: MOCK_COURSE.id },
        data: { status },
      });
      expect(mockSearchService.removeCourse).toHaveBeenCalledWith(MOCK_COURSE.id);
      expect(mockSearchService.indexCourse).not.toHaveBeenCalled();
      expectCachesInvalidated();
    });

    it('still invalidates caches when the search engine is unavailable', async () => {
      mockPrisma.course.updateMany.mockResolvedValue({ count: 1 });
      mockSearchService.removeCourse.mockRejectedValueOnce(new Error('meilisearch down'));

      await expect(service[method](MOCK_COURSE.id)).resolves.toBe(true);

      expectCachesInvalidated();
    });

    it('returns false and touches neither search nor cache when the course is unknown', async () => {
      mockPrisma.course.updateMany.mockResolvedValue({ count: 0 });

      await expect(service[method]('MISSING')).resolves.toBe(false);

      expect(mockSearchService.removeCourse).not.toHaveBeenCalled();
      expect(mockCache.invalidateNamespace).not.toHaveBeenCalled();
    });
  });

  describe('changeStatus() (issue #331)', () => {
    const course = (status: CourseStatus, extra: Record<string, unknown> = {}) => ({
      ...MOCK_COURSE,
      status,
      approvedAt: new Date(),
      description: 'Learn tailoring',
      language: 'English',
      avgRating: 0,
      totalReviews: 0,
      thumbnailUrl: null,
      instructor: { name: 'John' },
      ...extra,
    });

    it('lets the owner archive an ACTIVE course, delisting it from search and caches', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course(CourseStatus.ACTIVE));
      mockPrisma.course.update.mockResolvedValue(course(CourseStatus.ARCHIVED));

      const result = await service.changeStatus(MOCK_COURSE.id, OWNER, CourseStatus.ARCHIVED);

      expect(result.status).toBe(CourseStatus.ARCHIVED);
      expect(mockPrisma.course.update).toHaveBeenCalledWith({
        where: { id: MOCK_COURSE.id },
        data: { status: CourseStatus.ARCHIVED },
      });
      expect(mockSearchService.removeCourse).toHaveBeenCalledWith(MOCK_COURSE.id);
      expect(mockSearchService.indexCourse).not.toHaveBeenCalled();
      expectCachesInvalidated();
      expect(mockPrisma.adminAuditLog.create).not.toHaveBeenCalled();
    });

    it('lets the owner pause and republish an approved course', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course(CourseStatus.PAUSED));
      mockPrisma.course.update.mockResolvedValue(course(CourseStatus.ACTIVE));

      await service.changeStatus(MOCK_COURSE.id, OWNER, CourseStatus.ACTIVE);

      expect(mockSearchService.indexCourse).toHaveBeenCalledWith(
        expect.objectContaining({ id: MOCK_COURSE.id }),
      );
      expectCachesInvalidated();
    });

    it('prevents the owner from republishing a course that was never approved', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(
        course(CourseStatus.PAUSED, { approvedAt: null }),
      );

      await expect(
        service.changeStatus(MOCK_COURSE.id, OWNER, CourseStatus.ACTIVE),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.course.update).not.toHaveBeenCalled();
    });

    it('prevents a non-owner instructor from changing the status', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course(CourseStatus.ACTIVE));

      await expect(
        service.changeStatus(MOCK_COURSE.id, NON_OWNER, CourseStatus.ARCHIVED),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrisma.course.update).not.toHaveBeenCalled();
    });

    it('rejects an owner restoring an ARCHIVED course', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course(CourseStatus.ARCHIVED));

      await expect(
        service.changeStatus(MOCK_COURSE.id, OWNER, CourseStatus.PAUSED),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a no-op transition', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course(CourseStatus.ACTIVE));

      await expect(
        service.changeStatus(MOCK_COURSE.id, OWNER, CourseStatus.ACTIVE),
      ).rejects.toThrow(BadRequestException);
    });

    it('lets an admin unpublish any course and records an audit log entry', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(course(CourseStatus.ACTIVE));
      mockPrisma.course.update.mockResolvedValue(course(CourseStatus.PAUSED));

      await service.changeStatus(MOCK_COURSE.id, ADMIN, CourseStatus.PAUSED, 'Policy review');

      expect(mockSearchService.removeCourse).toHaveBeenCalledWith(MOCK_COURSE.id);
      expect(mockPrisma.adminAuditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorId: ADMIN.id,
          action: 'COURSE_PAUSED',
          targetId: MOCK_COURSE.id,
          metadata: expect.objectContaining({ from: 'ACTIVE', to: 'PAUSED', reason: 'Policy review' }),
        }),
      });
    });

    it('throws NotFoundException for an unknown course', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(null);

      await expect(
        service.changeStatus('MISSING', OWNER, CourseStatus.ARCHIVED),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('findOne() for delisted courses (issue #331)', () => {
    const delisted = (status: CourseStatus) => ({
      ...MOCK_COURSE,
      status,
      modules: [],
      _count: { enrollments: 1 },
      instructor: { id: 'instructor-id', name: 'John', stellarAddress: 'GABC' },
    });

    it.each([CourseStatus.ARCHIVED, CourseStatus.PAUSED])(
      'keeps a %s course accessible to enrolled students',
      async (status) => {
        mockPrisma.course.findUnique.mockResolvedValue(delisted(status));
        mockPrisma.enrollment.findFirst.mockResolvedValue({ id: 'enroll-1' });

        const result = await service.findOne(MOCK_COURSE.id, { userId: 'student-1' });

        expect(result.status).toBe(status);
      },
    );

    it('hides an ARCHIVED course from non-enrolled callers', async () => {
      mockPrisma.course.findUnique.mockResolvedValue(delisted(CourseStatus.ARCHIVED));
      mockPrisma.enrollment.findFirst.mockResolvedValue(null);

      await expect(
        service.findOne(MOCK_COURSE.id, { userId: 'stranger' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ----------------------------------------------------------
  // COURSE OWNERSHIP (issue #241)
  // ----------------------------------------------------------

  describe('course ownership enforcement', () => {
    const fullCourse = (status: CourseStatus) => ({
      ...MOCK_COURSE,
      status,
      modules: [],
      _count: { enrollments: 0 },
      instructor: { name: 'John', stellarAddress: 'GABC', avatarUrl: null, bio: null },
    });

    describe('assertCourseOwner()', () => {
      it('allows the instructor whose stellarAddress matches', () => {
        expect(() => service.assertCourseOwner(MOCK_COURSE, OWNER)).not.toThrow();
      });

      it('allows an ADMIN who does not own the course', () => {
        expect(() => service.assertCourseOwner(MOCK_COURSE, ADMIN)).not.toThrow();
      });

      it('throws ForbiddenException for a non-owner instructor', () => {
        expect(() => service.assertCourseOwner(MOCK_COURSE, NON_OWNER))
          .toThrow(ForbiddenException);
      });

      it('does not treat a missing stellarAddress as a match', () => {
        const noWallet = { id: 'someone', stellarAddress: null, role: UserRole.INSTRUCTOR };
        expect(() => service.assertCourseOwner({ instructorAddress: '' }, noWallet))
          .toThrow(ForbiddenException);
      });
    });

    describe('update()', () => {
      beforeEach(() => {
        mockPrisma.course.findUnique.mockResolvedValue(fullCourse(CourseStatus.DRAFT));
        mockPrisma.course.update.mockResolvedValue({ ...MOCK_COURSE, status: CourseStatus.DRAFT });
      });

      it('returns 403 for a non-owner instructor and does not write', async () => {
        await expect(service.update(MOCK_COURSE.id, NON_OWNER, { title: 'Hijacked' } as any))
          .rejects.toThrow(ForbiddenException);
        expect(mockPrisma.course.update).not.toHaveBeenCalled();
      });

      it.each([['owner', OWNER], ['admin', ADMIN]])('succeeds for the %s', async (_label, user) => {
        await service.update(MOCK_COURSE.id, user, { title: 'New title' } as any);
        expect(mockPrisma.course.update).toHaveBeenCalledWith({
          where: { id: MOCK_COURSE.id },
          data: { title: 'New title' },
        });
      });

      it('notifies each wishlister once when the price decreases', async () => {
        mockPrisma.course.findUnique.mockResolvedValue({
          ...fullCourse(CourseStatus.DRAFT),
          price: 50,
        });
        mockPrisma.course.update.mockResolvedValue({ ...MOCK_COURSE, price: 40, status: CourseStatus.ACTIVE });
        mockPrisma.wishlistItem.findMany.mockResolvedValue([
          { studentId: 'student-1' },
          { studentId: 'student-2' },
        ]);

        await service.update(MOCK_COURSE.id, OWNER, { price: 40 } as any);

        expect(mockPrisma.wishlistItem.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { courseId: MOCK_COURSE.id },
            select: { id: true, studentId: true },
            take: expect.any(Number),
          }),
        );
        expect(mockNotifications.notifyUser).toHaveBeenCalledTimes(2);
        expect(mockNotifications.notifyUser).toHaveBeenNthCalledWith(
          1,
          'student-1',
          NotificationType.COURSE_PRICE_DROP,
          'A wishlisted course is now cheaper',
          expect.stringContaining('dropped from 50 to 40'),
          { courseId: MOCK_COURSE.id, previousPrice: 50, currentPrice: 40 },
        );
      });

      it('does not notify wishlisters when the price is unchanged or higher', async () => {
        mockPrisma.course.findUnique.mockResolvedValue({
          ...fullCourse(CourseStatus.DRAFT),
          price: 50,
        });
        mockPrisma.course.update.mockResolvedValue({ ...MOCK_COURSE, status: CourseStatus.ACTIVE });

        await service.update(MOCK_COURSE.id, OWNER, { price: 50 } as any);
        await service.update(MOCK_COURSE.id, OWNER, { price: 60 } as any);

        expect(mockPrisma.wishlistItem.findMany).not.toHaveBeenCalled();
        expect(mockNotifications.notifyUser).not.toHaveBeenCalled();
      });

      it('blocks content and price changes on ACTIVE courses', async () => {
        mockPrisma.course.findUnique.mockResolvedValue(fullCourse(CourseStatus.ACTIVE));

        await expect(service.update(MOCK_COURSE.id, OWNER, { title: 'Changed title' } as any))
          .rejects.toThrow(ForbiddenException);
        await expect(service.update(MOCK_COURSE.id, OWNER, { price: 75 } as any))
          .rejects.toThrow(ForbiddenException);
        expect(mockPrisma.course.update).not.toHaveBeenCalled();
      });
    });

    describe('submitForReview()', () => {
      beforeEach(() => {
        mockPrisma.course.findUnique.mockResolvedValue(fullCourse(CourseStatus.DRAFT));
        mockPrisma.course.update.mockResolvedValue({ ...MOCK_COURSE, status: CourseStatus.PENDING });
      });

      it('returns 403 for a non-owner instructor and does not write', async () => {
        await expect(service.submitForReview(MOCK_COURSE.id, NON_OWNER))
          .rejects.toThrow(ForbiddenException);
        expect(mockPrisma.course.update).not.toHaveBeenCalled();
      });

      it.each([['owner', OWNER], ['admin', ADMIN]])('succeeds for the %s', async (_label, user) => {
        const result = await service.submitForReview(MOCK_COURSE.id, user);
        expect(result.status).toBe(CourseStatus.PENDING);
      });

      it('notifies admins that the course is awaiting review (issue #338)', async () => {
        await service.submitForReview(MOCK_COURSE.id, OWNER);
        expect(mockNotifications.notifyAdmins).toHaveBeenCalledWith(
          NotificationType.COURSE_SUBMITTED_FOR_REVIEW,
          'Course submitted for review',
          expect.any(String),
          expect.objectContaining({ courseId: MOCK_COURSE.id }),
        );
      });
    });

    describe('setPrerequisites()', () => {
      beforeEach(() => {
        mockPrisma.course.findUnique.mockResolvedValue(fullCourse(CourseStatus.ACTIVE));
        mockPrisma.coursePrerequisite.findMany.mockResolvedValue([]);
        mockPrisma.$transaction.mockImplementation(async (fn: any) => fn(mockPrisma));
      });

      it('returns 403 for a non-owner instructor and does not write', async () => {
        await expect(service.setPrerequisites(MOCK_COURSE.id, NON_OWNER, { prerequisiteIds: [] }))
          .rejects.toThrow(ForbiddenException);
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      });

      it.each([['owner', OWNER], ['admin', ADMIN]])('succeeds for the %s', async (_label, user) => {
        await expect(service.setPrerequisites(MOCK_COURSE.id, user, { prerequisiteIds: [] }))
          .resolves.toEqual([]);
        expect(mockPrisma.coursePrerequisite.deleteMany).toHaveBeenCalledWith({
          where: { courseId: MOCK_COURSE.id },
        });
      });
    });

    describe('removePrerequisite()', () => {
      beforeEach(() => {
        mockPrisma.course.findUnique.mockResolvedValue(fullCourse(CourseStatus.ACTIVE));
        mockPrisma.coursePrerequisite.findUnique.mockResolvedValue({ id: 'link-1' });
        mockPrisma.coursePrerequisite.delete.mockResolvedValue({ id: 'link-1' });
      });

      it('returns 403 for a non-owner instructor and does not delete', async () => {
        await expect(service.removePrerequisite(MOCK_COURSE.id, NON_OWNER, 'PREREQ-1'))
          .rejects.toThrow(ForbiddenException);
        expect(mockPrisma.coursePrerequisite.delete).not.toHaveBeenCalled();
      });

      it.each([['owner', OWNER], ['admin', ADMIN]])('succeeds for the %s', async (_label, user) => {
        await expect(service.removePrerequisite(MOCK_COURSE.id, user, 'PREREQ-1'))
          .resolves.toEqual({ message: 'Prerequisite removed successfully' });
        expect(mockPrisma.coursePrerequisite.delete).toHaveBeenCalledWith({ where: { id: 'link-1' } });
      });
    });

    describe('getStudentRoster() (issue #498)', () => {
      beforeEach(() => {
        mockPrisma.course.findUnique.mockResolvedValue(fullCourse(CourseStatus.ACTIVE));
        mockPrisma.$transaction.mockResolvedValue([
          [
            {
              id: 'enr-1',
              enrolledAt: new Date('2026-01-01'),
              progressPercent: 75,
              updatedAt: new Date('2026-01-02'),
              status: 'ACTIVE',
              student: {
                id: 'student-1',
                name: 'Alice Student',
                avatarUrl: 'https://example.com/avatar.png',
              },
            },
          ],
          1,
        ]);
      });

      it('returns 403 for a non-owner instructor', async () => {
        await expect(service.getStudentRoster(MOCK_COURSE.id, NON_OWNER, 1, 20))
          .rejects.toThrow(ForbiddenException);
      });

      it.each([['owner', OWNER], ['admin', ADMIN]])('returns student roster for %s without email/phone', async (_label, user) => {
        const result = await service.getStudentRoster(MOCK_COURSE.id, user, 1, 20);
        expect(result.data).toHaveLength(1);
        expect(result.data[0]).toEqual({
          enrollmentId: 'enr-1',
          studentId: 'student-1',
          name: 'Alice Student',
          avatarUrl: 'https://example.com/avatar.png',
          enrolledAt: expect.any(Date),
          progress: 75,
          lastActivity: expect.any(Date),
          status: 'ACTIVE',
        });
        expect((result.data[0] as any).email).toBeUndefined();
        expect((result.data[0] as any).phoneNumber).toBeUndefined();
        expect(result.meta.total).toBe(1);
      });
    });
  });
});

// -------------------------------------------------
// PREREQUISITES — cycle detection & unknown IDs
// -------------------------------------------------

describe('setPrerequisites() — cycle detection & validation', () => {
  let service: CoursesService;

  // Minimal tx client handed to the $transaction callback.
  // coursePrerequisite.findMany returns "other edges already in the DB"
  // (i.e. every edge whose courseId !== the one being updated).
  const makeTx = (otherEdges: Array<{ courseId: string; prerequisiteId: string }>) => ({
    coursePrerequisite: {
      deleteMany: jest.fn().mockResolvedValue({}),
      createMany:  jest.fn().mockResolvedValue({}),
      findMany:    jest.fn().mockResolvedValue(otherEdges),
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CoursesService(
      mockPrisma as any,
      mockNotifications as any,
      {} as any,
      mockSearchService as any,
      mockCache as any,
      { get: jest.fn(() => 20) } as any,
      {} as any,
    );
  });

  const ownerCourse = (id: string) => ({
    id,
    instructorAddress: OWNER.stellarAddress,
    instructorId: OWNER.id,
    instructor: { id: OWNER.id, stellarAddress: OWNER.stellarAddress },
    status: CourseStatus.ACTIVE,
  });

  /** Wire up Prisma mocks for a successful setPrerequisites call. */
  const mockSuccess = (
    courseId: string,
    prereqIds: string[],
    otherEdges: Array<{ courseId: string; prerequisiteId: string }> = [],
  ) => {
    mockPrisma.course.findUnique.mockResolvedValue(ownerCourse(courseId));
    mockPrisma.course.findMany.mockResolvedValue(
      prereqIds.map((id) => ({ id })),
    );
    const tx = makeTx(otherEdges);
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof tx) => Promise<unknown>) =>
      cb(tx),
    );
    return tx;
  };

  // ── self-cycle ────────────────────────────────────────────────────────────
  it('rejects a self-cycle (course lists itself as a prerequisite)', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(ownerCourse('A'));
    // findMany for unknown-ID check won't be reached (self-check is earlier).

    await expect(
      service.setPrerequisites('A', OWNER, { prerequisiteIds: ['A'] } as any),
    ).rejects.toThrow(ConflictException);

    // No DB writes should occur.
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── 2-node cycle: A→B, then B→A ──────────────────────────────────────────
  it('rejects a 2-node cycle (A requires B, B requires A)', async () => {
    // We are updating course B to require A.
    // The DB already contains the edge A→B.
    mockSuccess('B', ['A'], [{ courseId: 'A', prerequisiteId: 'B' }]);

    await expect(
      service.setPrerequisites('B', OWNER, { prerequisiteIds: ['A'] } as any),
    ).rejects.toThrow(ConflictException);
  });

  it('includes the cycle path in the 2-node ConflictException message', async () => {
    mockSuccess('B', ['A'], [{ courseId: 'A', prerequisiteId: 'B' }]);

    const err = await service
      .setPrerequisites('B', OWNER, { prerequisiteIds: ['A'] } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    // Both nodes must appear in the reported path.
    expect(err.message).toMatch(/A/);
    expect(err.message).toMatch(/B/);
  });

  // ── 3-node cycle: A→B→C→A ────────────────────────────────────────────────
  it('rejects a 3-node cycle (A→B, B→C already exist; adding C→A closes the loop)', async () => {
    // Updating course C to require A; existing DB has A→B and B→C.
    mockSuccess('C', ['A'], [
      { courseId: 'A', prerequisiteId: 'B' },
      { courseId: 'B', prerequisiteId: 'C' },
    ]);

    await expect(
      service.setPrerequisites('C', OWNER, { prerequisiteIds: ['A'] } as any),
    ).rejects.toThrow(ConflictException);
  });

  // ── clean DAG — no cycle ─────────────────────────────────────────────────
  it('accepts a valid DAG (A→B, A→C, B→C — no cycle)', async () => {
    // Updating course A to require B and C; existing DB has B→C.
    mockSuccess('A', ['B', 'C'], [{ courseId: 'B', prerequisiteId: 'C' }]);

    // getPrerequisites is called after the transaction.
    mockPrisma.coursePrerequisite.findMany.mockResolvedValue([]);

    await expect(
      service.setPrerequisites('A', OWNER, { prerequisiteIds: ['B', 'C'] } as any),
    ).resolves.toBeDefined();
  });

  // ── unknown prerequisite IDs ──────────────────────────────────────────────
  it('throws BadRequestException (400) listing unknown prerequisite IDs', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(ownerCourse('A'));
    // Only 'B' exists; 'GHOST' does not.
    mockPrisma.course.findMany.mockResolvedValue([{ id: 'B' }]);

    const err = await service
      .setPrerequisites('A', OWNER, { prerequisiteIds: ['B', 'GHOST'] } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toMatch(/GHOST/);
    // Transaction must not be entered.
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('throws BadRequestException listing ALL unknown IDs when none exist', async () => {
    mockPrisma.course.findUnique.mockResolvedValue(ownerCourse('A'));
    mockPrisma.course.findMany.mockResolvedValue([]); // nothing found

    const err = await service
      .setPrerequisites('A', OWNER, { prerequisiteIds: ['X', 'Y', 'Z'] } as any)
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toMatch(/X/);
    expect(err.message).toMatch(/Y/);
    expect(err.message).toMatch(/Z/);
  });

  it('does not query course.findMany when prerequisiteIds is empty (clears list)', async () => {
    mockSuccess('A', [], []);
    mockPrisma.coursePrerequisite.findMany.mockResolvedValue([]);

    await service.setPrerequisites('A', OWNER, { prerequisiteIds: [] } as any);

    // No ID-existence check needed for an empty list.
    expect(mockPrisma.course.findMany).not.toHaveBeenCalled();
  });
});
});
