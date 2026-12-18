/**
 * Issue #440 — anonymous visitors can browse tags and PUBLISHED learning paths;
 * unpublished paths and every write stay restricted.
 *
 * The real controllers, RolesGuard, ValidationPipe and LearningPathsService run
 * over HTTP. Only authentication is replaced: JwtAuthGuard and
 * OptionalJwtAuthGuard read the caller from an `x-test-role` header instead of
 * a JWT, keeping their contract (401 without credentials / anonymous allowed).
 */
import { Test } from '@nestjs/testing';
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import * as request from 'supertest';
import { LearningPathStatus, UserRole } from '@prisma/client';
import { TagsController } from '../src/modules/tags/tags.controller';
import { TagsService } from '../src/modules/tags/tags.service';
import { LearningPathsController } from '../src/modules/learning-paths/learning-paths.controller';
import { LearningPathsService } from '../src/modules/learning-paths/learning-paths.service';
import { PathCertificatesService } from '../src/modules/certificates/path-certificates.service';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../src/common/guards/optional-jwt-auth.guard';

const userFrom = (ctx: ExecutionContext) => {
  const req = ctx.switchToHttp().getRequest();
  const role = req.headers['x-test-role'];
  return { req, user: role ? { id: `${String(role).toLowerCase()}-1`, role } : null };
};

class TestJwtAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const { req, user } = userFrom(ctx);
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

class TestOptionalJwtAuthGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const { req, user } = userFrom(ctx);
    req.user = user;
    return true;
  }
}

const path = (status: LearningPathStatus) => ({
  id: `path-${status.toLowerCase()}`,
  title: `${status} path`,
  slug: `${status.toLowerCase()}-path`,
  status,
  courses: [],
});

describe('Public catalogue reads (e2e, issue #440)', () => {
  let app: INestApplication;

  const tagsService = {
    findAll: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }),
    findOne: jest.fn().mockResolvedValue({ id: 'tag-1', name: 'tailoring' }),
    findByCourse: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({ id: 'tag-2' }),
    update: jest.fn(),
    remove: jest.fn(),
  };

  const prisma = {
    learningPath: {
      findMany: jest.fn(),
      count: jest.fn(),
      findUnique: jest.fn(),
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [TagsController, LearningPathsController],
      providers: [
        LearningPathsService,
        { provide: TagsService, useValue: tagsService },
        { provide: PrismaService, useValue: prisma },
        { provide: PathCertificatesService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard).useClass(TestJwtAuthGuard)
      .overrideGuard(OptionalJwtAuthGuard).useClass(TestOptionalJwtAuthGuard)
      .compile();

    app = moduleRef.createNestApplication();
    // Mirrors the global pipe configured in main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.learningPath.findMany.mockResolvedValue([path(LearningPathStatus.PUBLISHED)]);
    prisma.learningPath.count.mockResolvedValue(1);
    prisma.learningPath.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(
        Object.values(LearningPathStatus)
          .map(path)
          .find((p) => p.id === where.id) ?? null,
      ),
    );
  });

  const http = () => request(app.getHttpServer());

  describe('tags', () => {
    it('lists tags without authentication', async () => {
      const res = await http().get('/tags');
      expect(res.status).toBe(200);
      expect(tagsService.findAll).toHaveBeenCalled();
    });

    it('returns a single tag without authentication', async () => {
      const res = await http().get('/tags/tag-1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: 'tag-1', name: 'tailoring' });
    });

    it("returns a course's tags without authentication", async () => {
      const res = await http().get('/tags/course/course-1');
      expect(res.status).toBe(200);
      expect(tagsService.findByCourse).toHaveBeenCalledWith('course-1');
    });

    it('still requires a login to create, update or delete tags', async () => {
      expect((await http().post('/tags').send({ label: 'Sewing' })).status).toBe(401);
      expect((await http().patch('/tags/tag-1').send({ label: 'Sewing' })).status).toBe(401);
      expect((await http().delete('/tags/tag-1')).status).toBe(401);
      expect(tagsService.create).not.toHaveBeenCalled();
      expect(tagsService.update).not.toHaveBeenCalled();
      expect(tagsService.remove).not.toHaveBeenCalled();
    });

    it('still restricts tag writes to admins', async () => {
      const res = await http().post('/tags').set('x-test-role', UserRole.STUDENT).send({ label: 'Sewing' });
      expect(res.status).toBe(403);
      expect(tagsService.create).not.toHaveBeenCalled();
    });
  });

  describe('learning paths', () => {
    it('lists only PUBLISHED paths for anonymous callers', async () => {
      const res = await http().get('/learning-paths');

      expect(res.status).toBe(200);
      expect(prisma.learningPath.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: LearningPathStatus.PUBLISHED } }),
      );
    });

    it('ignores a ?status filter from anonymous callers', async () => {
      const res = await http().get('/learning-paths?status=DRAFT');

      expect(res.status).toBe(200);
      expect(prisma.learningPath.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: LearningPathStatus.PUBLISHED } }),
      );
    });

    it('lets an admin list DRAFT paths', async () => {
      const res = await http().get('/learning-paths?status=DRAFT').set('x-test-role', UserRole.ADMIN);

      expect(res.status).toBe(200);
      expect(prisma.learningPath.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { status: LearningPathStatus.DRAFT } }),
      );
    });

    it('shows a PUBLISHED path to anonymous callers', async () => {
      const res = await http().get('/learning-paths/path-published');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe(LearningPathStatus.PUBLISHED);
    });

    it.each([LearningPathStatus.DRAFT, LearningPathStatus.ARCHIVED])(
      'hides a %s path from anonymous callers and students (404)',
      async (status) => {
        const id = `path-${status.toLowerCase()}`;
        expect((await http().get(`/learning-paths/${id}`)).status).toBe(404);
        expect((await http().get(`/learning-paths/${id}`).set('x-test-role', UserRole.STUDENT)).status).toBe(404);
      },
    );

    it('shows a DRAFT path to an admin', async () => {
      const res = await http().get('/learning-paths/path-draft').set('x-test-role', UserRole.ADMIN);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe(LearningPathStatus.DRAFT);
    });

    it('still requires a login for personal and write routes', async () => {
      expect((await http().get('/learning-paths/my')).status).toBe(401);
      expect((await http().get('/learning-paths/path-published/progress')).status).toBe(401);
      expect((await http().post('/learning-paths/path-published/enroll')).status).toBe(401);
      expect((await http().post('/learning-paths').send({ title: 'New path' })).status).toBe(401);
    });

    it('still restricts publishing to admins', async () => {
      const res = await http().post('/learning-paths/path-draft/publish').set('x-test-role', UserRole.STUDENT);
      expect(res.status).toBe(403);
    });
  });
});
