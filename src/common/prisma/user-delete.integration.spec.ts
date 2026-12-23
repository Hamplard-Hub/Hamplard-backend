import { randomUUID } from 'crypto';
import { PrismaService } from './prisma.service';

// Explicitly opt in with a disposable database, as auth-cleanup.integration.spec.ts does.
const databaseUrl = process.env.ON_DELETE_TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;

describeDatabase('User hard delete cascades (PostgreSQL)', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url: databaseUrl } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('deletes a student with sessions and lesson progress', async () => {
    const suffix = randomUUID();
    const instructorAddress = `GI-${suffix}`;
    const studentAddress = `GS-${suffix}`;
    const courseId = randomUUID();
    const instructor = await prisma.user.create({
      data: { stellarAddress: instructorAddress },
    });
    const student = await prisma.user.create({
      data: { stellarAddress: studentAddress },
    });
    const course = await prisma.course.create({
      data: {
        id: courseId,
        instructorAddress,
        title: 'On delete test course',
        category: 'test',
        price: 0,
      },
    });
    const courseModule = await prisma.courseModule.create({
      data: { courseId: course.id, title: 'Module', position: 1 },
    });
    const lesson = await prisma.lesson.create({
      data: { moduleId: courseModule.id, title: 'Lesson', position: 1 },
    });
    const enrollment = await prisma.enrollment.create({
      data: { studentId: student.id, courseId: course.id, amountPaid: 0 },
    });
    await prisma.lessonProgress.create({
      data: { enrollmentId: enrollment.id, lessonId: lesson.id },
    });
    await prisma.session.create({
      data: {
        userId: student.id,
        jti: randomUUID(),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    try {
      await prisma.user.delete({ where: { id: student.id } });

      expect(await prisma.user.count({ where: { id: student.id } })).toBe(0);
      expect(await prisma.session.count({ where: { userId: student.id } })).toBe(0);
      expect(await prisma.enrollment.count({ where: { id: enrollment.id } })).toBe(0);
      expect(await prisma.lessonProgress.count({ where: { enrollmentId: enrollment.id } })).toBe(0);
    } finally {
      // Remove the fixture tree explicitly, child first, so cleanup does not depend on
      // which non-cascading rules are in force.
      await prisma.lessonProgress.deleteMany({ where: { lessonId: lesson.id } });
      await prisma.enrollment.deleteMany({ where: { courseId: course.id } });
      await prisma.lesson.deleteMany({ where: { moduleId: courseModule.id } });
      await prisma.courseModule.deleteMany({ where: { courseId: course.id } });
      await prisma.course.deleteMany({ where: { id: course.id } });
      await prisma.user.deleteMany({ where: { id: { in: [student.id, instructor.id] } } });
    }
  }, 30_000);
});
