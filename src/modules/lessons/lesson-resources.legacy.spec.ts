// drip-schedule.service has an unrelated broken import on main; stub it.
jest.mock('./drip-schedule.service', () => ({ DripScheduleService: class {} }));

import { LessonsService } from './lessons.service';

describe('LessonsService legacy resourceUrl compatibility (#499)', () => {
  let prisma: any;
  let cdn: any;
  let service: LessonsService;
  const owner = { id: 'u1', role: 'ADMIN' };

  beforeEach(() => {
    prisma = {
      course: { findUnique: jest.fn() },
      courseModule: {
        findUnique: jest.fn().mockResolvedValue({ id: 'm1', courseId: 'c1', course: {} }),
      },
      lesson: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'l1',
          position: 1,
          module: { id: 'm1', courseId: 'c1' },
        }),
        create: jest.fn().mockResolvedValue({ id: 'l1' }),
        update: jest.fn().mockResolvedValue({ id: 'l1' }),
        aggregate: jest.fn().mockResolvedValue({ _count: { _all: 1 }, _sum: { videoDuration: 0 } }),
      },
      lessonResource: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    prisma.course.findUnique.mockResolvedValue({ id: 'c1', instructorAddress: 'x' });
    prisma.course.update = jest.fn();
    cdn = {
      signLessonMediaUrl: jest.fn((u: string) => ({
        url: `${u}?signature=abc`,
        expiresAt: 'soon',
      })),
    };
    service = new LessonsService(
      prisma,
      {} as any,
      { resyncCourseSchedules: jest.fn() } as any,
      cdn,
    );
    jest.spyOn(service as any, 'recomputeCourseCounters').mockResolvedValue(undefined);
  });

  it('mirrors a resourceUrl set at lesson creation into lesson_resources (idempotently)', async () => {
    await service.createLesson(
      'm1',
      { title: 't', position: 1, resourceUrl: ' https://x.test/a/guide.pdf?v=1 ' },
      owner,
    );
    expect(prisma.lessonResource.createMany).toHaveBeenCalledWith({
      data: [
        {
          lessonId: 'l1',
          url: 'https://x.test/a/guide.pdf?v=1',
          title: 'guide.pdf',
          fileName: 'guide.pdf',
        },
      ],
      skipDuplicates: true,
    });
  });

  it('mirrors on update, and ignores empty/blank legacy values', async () => {
    await service.updateLesson(
      'l1',
      { resourceUrl: '/uploads/courses/c1/lessons/l1/x.pdf' },
      owner,
    );
    expect(prisma.lessonResource.createMany).toHaveBeenCalledTimes(1);

    prisma.lessonResource.createMany.mockClear();
    await service.updateLesson('l1', { resourceUrl: '   ' }, owner);
    await service.updateLesson('l1', { resourceUrl: '' }, owner);
    await service.updateLesson('l1', { title: 'only title' }, owner);
    await service.createLesson('m1', { title: 't', position: 1 }, owner);
    expect(prisma.lessonResource.createMany).not.toHaveBeenCalled();
  });

  it('exposes resources with signed URLs on the lesson viewer response, keeping resourceUrl', async () => {
    prisma.lesson.findUnique.mockResolvedValue({
      id: 'l1',
      videoUrl: null,
      resourceUrl: '/uploads/courses/c1/lessons/l1/x.pdf',
      module: { course: {} },
      assignment: null,
    });
    prisma.lessonResource.findMany.mockResolvedValue([
      {
        id: 'r1',
        lessonId: 'l1',
        title: 'X',
        url: '/uploads/courses/c1/lessons/l1/x.pdf',
        fileName: 'x.pdf',
        size: 10,
        type: 'application/pdf',
        createdAt: new Date(),
      },
    ]);
    cdn.signLessonMediaUrl.mockImplementation((u: string | null) =>
      u ? { url: `${u}?signature=abc`, expiresAt: 'soon' } : null,
    );
    const lesson: any = await service.findLessonForViewer('l1');
    expect(lesson.resourceUrl).toBe('/uploads/courses/c1/lessons/l1/x.pdf'); // compatibility
    expect(lesson.resources).toHaveLength(1);
    expect(lesson.resources[0].downloadUrl).toContain('signature=abc');
    expect(lesson.resources[0].url).toBeUndefined();
  });
});
