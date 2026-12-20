import { NotFoundException } from '@nestjs/common';
import { NotificationType, Prisma } from '@prisma/client';
import { CertificateIssuanceProcessor } from './certificate-issuance.processor';
import { PathCertificatesService } from './path-certificates.service';

describe('PathCertificatesService', () => {
  const prisma = {
    learningPathEnrollment: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    learningPathCertificate: { findUnique: jest.fn(), create: jest.fn() },
    enrollment: { count: jest.fn() },
    $transaction: jest.fn(),
  };
  const notifications = { notifyUser: jest.fn() };
  const pdf = { renderForCategory: jest.fn() };
  let service: PathCertificatesService;

  beforeEach(() => {
    jest.resetAllMocks();
    service = new PathCertificatesService(prisma as any, notifications as any, pdf as any);

    prisma.$transaction.mockImplementation((callback: any) => callback(prisma));
    prisma.learningPathCertificate.findUnique.mockResolvedValue(null);
    prisma.learningPathCertificate.create.mockImplementation(({ data }: any) =>
      Promise.resolve(data),
    );
    prisma.learningPathEnrollment.findUnique.mockResolvedValue({
      id: 'path-enrollment-1',
      path: { title: 'Fashion Design', courses: [{ courseId: 'c-1' }, { courseId: 'c-2' }] },
    });
  });

  it('issues a certificate and notifies once every course is completed', async () => {
    prisma.enrollment.count.mockResolvedValue(2);

    const certificate = await service.issueIfCompleted('student-1', 'path-1');

    expect(certificate).toMatchObject({ pathId: 'path-1', pathTitle: 'Fashion Design' });
    expect(prisma.learningPathEnrollment.update).toHaveBeenCalledWith({
      where: { id: 'path-enrollment-1' },
      data: { completedAt: certificate.issuedAt },
    });
    expect(notifications.notifyUser).toHaveBeenCalledWith(
      'student-1',
      NotificationType.CERTIFICATE_ISSUED,
      expect.any(String),
      expect.stringContaining('Fashion Design'),
      { certificateId: certificate.id, pathId: 'path-1' },
    );
  });

  it('issues nothing while a course is unfinished', async () => {
    prisma.enrollment.count.mockResolvedValue(1);

    await expect(service.issueIfCompleted('student-1', 'path-1')).resolves.toBeNull();
    expect(prisma.learningPathCertificate.create).not.toHaveBeenCalled();
    expect(notifications.notifyUser).not.toHaveBeenCalled();
  });

  it('issues nothing when the student never started the path', async () => {
    prisma.learningPathEnrollment.findUnique.mockResolvedValue(null);

    await expect(service.issueIfCompleted('student-1', 'path-1')).resolves.toBeNull();
    expect(prisma.learningPathCertificate.create).not.toHaveBeenCalled();
  });

  it('returns an existing certificate without notifying again', async () => {
    const existing = { id: 'PATH-1' };
    prisma.learningPathCertificate.findUnique.mockResolvedValue(existing);

    await expect(service.issueIfCompleted('student-1', 'path-1')).resolves.toBe(existing);
    expect(notifications.notifyUser).not.toHaveBeenCalled();
  });

  it('returns the other certificate when a concurrent call issued it first', async () => {
    const winner = { id: 'PATH-WINNER' };
    prisma.enrollment.count.mockResolvedValue(2);
    prisma.learningPathCertificate.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(winner);
    prisma.learningPathCertificate.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.22.0',
      }),
    );

    await expect(service.issueIfCompleted('student-1', 'path-1')).resolves.toBe(winner);
    expect(notifications.notifyUser).not.toHaveBeenCalled();
  });

  it('checks every unfinished path that contains the completed course', async () => {
    prisma.learningPathEnrollment.findMany.mockResolvedValue([
      { pathId: 'path-1' },
      { pathId: 'path-2' },
    ]);
    prisma.enrollment.count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    const issued = await service.issueForCompletedCourse('student-1', 'c-1');

    expect(issued.map((certificate) => certificate.pathId)).toEqual(['path-1']);
    expect(prisma.learningPathEnrollment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          studentId: 'student-1',
          completedAt: null,
          path: { courses: { some: { courseId: 'c-1' } } },
        },
      }),
    );
  });

  it('returns 404 for the PDF of a path the student has not finished', async () => {
    await expect(service.getPdf('student-1', 'path-1')).rejects.toThrow(NotFoundException);
    expect(pdf.renderForCategory).not.toHaveBeenCalled();
  });
});

describe('CertificateIssuanceProcessor', () => {
  const job = { id: '1', data: { studentId: 'student-1', courseId: 'c-1' } } as any;

  it('still issues path certificates when the course certificate fails, then fails the job', async () => {
    const certificates = {
      issueAutomatic: jest.fn().mockRejectedValue(new Error('no template')),
    };
    const pathCertificates = { issueForCompletedCourse: jest.fn().mockResolvedValue([]) };
    const processor = new CertificateIssuanceProcessor(
      certificates as any,
      pathCertificates as any,
    );

    await expect(processor.process(job)).rejects.toThrow('no template');
    expect(pathCertificates.issueForCompletedCourse).toHaveBeenCalledWith('student-1', 'c-1');
  });
});
