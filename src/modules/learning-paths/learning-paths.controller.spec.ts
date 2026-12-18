import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as request from 'supertest';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PathCertificatesService } from '../certificates/path-certificates.service';
import { LearningPathsController } from './learning-paths.controller';
import { LearningPathsService } from './learning-paths.service';

jest.mock('../certificates/path-certificates.service', () => ({
  PathCertificatesService: class {},
}));

describe('Learning path authoring (HTTP)', () => {
  let app: INestApplication;
  const prisma = {
    learningPath: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    learningPathCourse: { createMany: jest.fn() },
    course: { findMany: jest.fn() },
    coursePrerequisite: { findMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const draft = {
    id: 'path',
    title: 'Tailoring',
    slug: 'tailoring',
    status: 'DRAFT',
    updatedAt: new Date(),
    createdById: 'author',
    createdBy: { id: 'author', role: 'INSTRUCTOR' },
    courses: [{ courseId: 'a' }, { courseId: 'b' }],
  };
  const active = ['a', 'b'].map((id) => ({ id, status: 'ACTIVE', instructor: { id: 'author' } }));
  const body = { title: draft.title, courseIds: ['a', 'b'] };
  const url = '/learning-paths';
  const pathUrl = url + '/path';
  const coursesUrl = pathUrl + '/courses';
  const publishUrl = pathUrl + '/publish';
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LearningPathsController],
      providers: [
        LearningPathsService,
        { provide: PrismaService, useValue: prisma },
        { provide: PathCertificatesService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const req = ctx.switchToHttp().getRequest();
          req.user = { id: req.headers.actor || 'author', role: req.headers.role || 'INSTRUCTOR' };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  afterAll(() => app.close());

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation((work) => work(prisma));
    prisma.learningPath.findUnique.mockImplementation(({ where }) => (where.id ? draft : null));
    prisma.learningPath.create.mockImplementation(({ data }) => ({ id: draft.id, ...data }));
    prisma.learningPath.update.mockImplementation(({ data }) => ({ ...draft, ...data }));
    prisma.course.findMany.mockResolvedValue(active);
    prisma.coursePrerequisite.findMany.mockResolvedValue([]);
  });

  it('allows an instructor to create and edit their own draft and reorder courses', async () => {
    await http().post(url).send(body).expect(201);
    expect(prisma.learningPath.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ createdById: 'author', status: 'DRAFT' }),
    });
    const edit = await http().patch(pathUrl).send({ description: 'Basics' }).expect(200);
    expect(edit.body.description).toBe('Basics');
    await http()
      .put(coursesUrl)
      .send({ courseIds: ['b', 'a'] })
      .expect(200);
    expect(prisma.learningPath.update).toHaveBeenLastCalledWith({
      where: { id: draft.id, status: 'DRAFT', updatedAt: draft.updatedAt },
      data: expect.objectContaining({
        courses: {
          deleteMany: {},
          createMany: {
            data: [
              { courseId: 'b', position: 0 },
              { courseId: 'a', position: 1 },
            ],
          },
        },
      }),
    });
  });

  it('returns a conflict if the draft changes during approval', async () => {
    prisma.learningPath.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No matching path', {
        code: 'P2025',
        clientVersion: Prisma.prismaVersion.client,
      }),
    );
    await http().post(publishUrl).set('role', 'ADMIN').expect(409);
    expect(prisma.learningPath.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: draft.id, status: 'DRAFT', updatedAt: draft.updatedAt },
      }),
    );
  });

  it.each([
    ['another instructor’s course', { instructor: { id: 'other' } }, 403],
    ['a paused course', { status: 'PAUSED' }, 400],
  ] as const)('rejects %s on creation, editing and approval', async (_, change, status) => {
    prisma.course.findMany.mockResolvedValue([active[0], { ...active[1], ...change }]);
    await http().post(url).send(body).expect(status);
    await http().put(coursesUrl).send({ courseIds: body.courseIds }).expect(status);
    await http().patch(pathUrl).send({ description: 'Basics' }).expect(status);
    await http().post(publishUrl).set('role', 'ADMIN').expect(status);
    expect(prisma.learningPath.create).not.toHaveBeenCalled();
    expect(prisma.learningPath.update).not.toHaveBeenCalled();
  });

  it.each([{ createdById: 'other' }, { status: 'PUBLISHED' }, { status: 'ARCHIVED' }])(
    'blocks instructor edits when the path has %j',
    async (change) => {
      prisma.learningPath.findUnique.mockResolvedValue({ ...draft, ...change });
      await http().patch(pathUrl).send({ title: 'New title' }).expect(403);
      await http().put(coursesUrl).send({ courseIds: body.courseIds }).expect(403);
      expect(prisma.learningPath.update).not.toHaveBeenCalled();
    },
  );

  it('keeps drafts private to the author and admins', async () => {
    prisma.learningPath.findMany.mockResolvedValue([draft]);
    prisma.learningPath.count.mockResolvedValue(1);
    await http()
      .get(url + '?status=DRAFT')
      .expect(200);
    expect(prisma.learningPath.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'DRAFT', createdById: 'author' } }),
    );
    await http().get(pathUrl).expect(200);
    await http().get(pathUrl).set('actor', 'other').expect(404);
    await http().get(pathUrl).set('role', 'STUDENT').expect(404);
    await http().get(pathUrl).set('actor', 'admin').set('role', 'ADMIN').expect(200);
  });

  it('reserves publication, unpublishing and deletion for admins', async () => {
    await http().post(publishUrl).expect(403);
    await http()
      .post(pathUrl + '/unpublish')
      .expect(403);
    await http().delete(pathUrl).expect(403);
    await http().patch(pathUrl).send({ status: 'PUBLISHED' }).expect(400);
    const published = await http().post(publishUrl).set('role', 'ADMIN').expect(200);
    expect(published.body.status).toBe('PUBLISHED');
  });

  it('keeps students out of authoring routes', async () => {
    await http().post(url).set('role', 'STUDENT').send(body).expect(403);
    await http().patch(pathUrl).set('role', 'STUDENT').send({ title: 'Test' }).expect(403);
    await http()
      .put(coursesUrl)
      .set('role', 'STUDENT')
      .send({ courseIds: body.courseIds })
      .expect(403);
  });

  it('still allows admins to curate across instructors', async () => {
    prisma.course.findMany.mockResolvedValue([
      active[0],
      { ...active[1], instructor: { id: 'other' } },
    ]);
    await http().post(url).set('role', 'ADMIN').send(body).expect(201);
  });
});
