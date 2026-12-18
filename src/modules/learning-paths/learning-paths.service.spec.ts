import { NotFoundException } from '@nestjs/common';
import { LearningPathsService } from './learning-paths.service';

jest.mock('../certificates/path-certificates.service', () => ({
  PathCertificatesService: class {},
}));

describe('LearningPathsService student enrollment', () => {
  const prisma = {
    learningPath: { findUnique: jest.fn() },
    learningPathEnrollment: { upsert: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    enrollment: { findMany: jest.fn() },
  };
  const pathCertificates = { issueIfCompleted: jest.fn() };
  let service: LearningPathsService;

  beforeEach(() => {
    jest.resetAllMocks();
    service = new LearningPathsService(prisma as any, pathCertificates as any);
  });

  describe('enroll', () => {
    beforeEach(() => {
      prisma.learningPath.findUnique.mockResolvedValue({ status: 'PUBLISHED' });
      prisma.learningPathEnrollment.upsert.mockResolvedValue({ id: 'pe-1', pathId: 'path-1' });
    });

    it('starts a published path', async () => {
      pathCertificates.issueIfCompleted.mockResolvedValue(null);

      await expect(service.enroll('path-1', 'student-1')).resolves.toEqual({
        id: 'pe-1',
        pathId: 'path-1',
        completedAt: null,
        certificate: null,
      });
      expect(prisma.learningPathEnrollment.upsert).toHaveBeenCalledWith({
        where: { studentId_pathId: { studentId: 'student-1', pathId: 'path-1' } },
        create: { studentId: 'student-1', pathId: 'path-1' },
        update: {},
      });
    });

    it('returns the certificate when every course was already completed', async () => {
      const certificate = { id: 'PATH-1', issuedAt: new Date() };
      pathCertificates.issueIfCompleted.mockResolvedValue(certificate);

      await expect(service.enroll('path-1', 'student-1')).resolves.toMatchObject({
        completedAt: certificate.issuedAt,
        certificate,
      });
    });

    it.each([null, { status: 'DRAFT' }, { status: 'ARCHIVED' }])(
      'returns 404 for an unavailable path (%j)',
      async (path) => {
        prisma.learningPath.findUnique.mockResolvedValue(path);

        await expect(service.enroll('path-1', 'student-1')).rejects.toThrow(NotFoundException);
        expect(prisma.learningPathEnrollment.upsert).not.toHaveBeenCalled();
      },
    );
  });

  it('lists started paths with their progress', async () => {
    const enrolledAt = new Date();
    prisma.learningPathEnrollment.findMany.mockResolvedValue([
      {
        enrolledAt,
        completedAt: null,
        path: {
          id: 'path-1',
          title: 'Fashion Design',
          courses: [{ courseId: 'c-1' }, { courseId: 'c-2' }, { courseId: 'c-3' }],
          certificates: [],
        },
      },
    ]);
    prisma.learningPathEnrollment.count.mockResolvedValue(1);
    prisma.enrollment.findMany.mockResolvedValue([{ courseId: 'c-1' }]);

    await expect(service.findMine('student-1')).resolves.toEqual({
      data: [
        {
          path: { id: 'path-1', title: 'Fashion Design' },
          enrolledAt,
          completedAt: null,
          totalCourses: 3,
          completedCount: 1,
          percentComplete: 33,
          certificate: null,
        },
      ],
      meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
    });
  });
});
