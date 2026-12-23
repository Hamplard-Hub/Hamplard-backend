/**
 * Runs the #499 backfill SQL against Postgres. Skipped unless TEST_DATABASE_URL
 * points at a database with the lesson_resources table (e.g. `prisma db push`).
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';

const url = process.env.TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb('lesson_resources backfill migration (#499)', () => {
  // describe.skip still runs this callback, so never construct the client without a URL.
  const prisma = new PrismaClient(url ? { datasources: { db: { url } } } : undefined);
  const tag = `mig-${Date.now()}`;
  const sql = fs.readFileSync(
    path.join(
      __dirname,
      '../../../prisma/schema/migrations/20261218000200_add_lesson_resources/migration.sql',
    ),
    'utf8',
  );
  const backfill = sql.slice(sql.indexOf('INSERT INTO "lesson_resources"'));

  beforeAll(async () => {
    await prisma.user.create({ data: { id: `${tag}-u`, stellarAddress: `${tag}-g` } as any });
    await prisma.course.create({
      data: {
        id: `${tag}-c`,
        instructorAddress: `${tag}-g`,
        title: 't',
        category: 'c',
        price: 1,
      } as any,
    });
    await prisma.courseModule.create({
      data: { id: `${tag}-m`, courseId: `${tag}-c`, title: 'm', position: 1 } as any,
    });
    const mk = (k: string, resourceUrl: string | null, position: number) =>
      prisma.lesson.create({
        data: { id: `${tag}-${k}`, moduleId: `${tag}-m`, title: k, position, resourceUrl } as any,
      });
    await mk('a', '/uploads/courses/c/lessons/a/Pattern.pdf', 1);
    await mk('b', '  https://cdn.test/files/list.pdf?x=1  ', 2);
    await mk('null', null, 3);
    await mk('empty', '', 4);
    await mk('blank', '   ', 5);
  });

  afterAll(async () => {
    await prisma.lessonResource.deleteMany({ where: { lessonId: { startsWith: tag } } });
    await prisma.lesson.deleteMany({ where: { id: { startsWith: tag } } });
    await prisma.courseModule.deleteMany({ where: { id: `${tag}-m` } });
    await prisma.course.deleteMany({ where: { id: `${tag}-c` } });
    await prisma.user.deleteMany({ where: { id: `${tag}-u` } });
    await prisma.$disconnect();
  });

  it('copies non-empty legacy URLs once, skips null/blank, keeps lessons.resourceUrl, and is idempotent', async () => {
    await prisma.$executeRawUnsafe(backfill);
    await prisma.$executeRawUnsafe(backfill); // second run must not duplicate

    const rows = await prisma.lessonResource.findMany({
      where: { lessonId: { startsWith: tag } },
      orderBy: { lessonId: 'asc' },
    });
    expect(
      rows.map((r) => [r.lessonId.replace(`${tag}-`, ''), r.title, r.url, r.size, r.type]),
    ).toEqual([
      ['a', 'Pattern.pdf', '/uploads/courses/c/lessons/a/Pattern.pdf', null, null],
      ['b', 'list.pdf', 'https://cdn.test/files/list.pdf?x=1', null, null],
    ]);

    const lessonA = await prisma.lesson.findUnique({ where: { id: `${tag}-a` } });
    expect(lessonA?.resourceUrl).toBe('/uploads/courses/c/lessons/a/Pattern.pdf');
  });
});
