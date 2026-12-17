import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  EnrollmentStatus, LearningPathCertificate, NotificationType, Prisma,
} from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../../common/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CertificatePdfService } from './certificate-pdf.service';

/** Certificate-template category an admin activates to style path certificates. */
export const PATH_CERTIFICATE_CATEGORY = 'Learning Path';

@Injectable()
export class PathCertificatesService {
  private readonly logger = new Logger(PathCertificatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly pdfService: CertificatePdfService,
  ) {}

  /**
   * Called whenever a student completes a course. Issues a certificate for each
   * started path that the course finishes. Idempotent, so safe to retry.
   */
  async issueForCompletedCourse(
    studentId: string,
    courseId: string,
  ): Promise<LearningPathCertificate[]> {
    const openPaths = await this.prisma.learningPathEnrollment.findMany({
      where: {
        studentId,
        completedAt: null,
        path: { courses: { some: { courseId } } },
      },
      select: { pathId: true },
    });

    const issued: LearningPathCertificate[] = [];
    for (const { pathId } of openPaths) {
      const certificate = await this.issueIfCompleted(studentId, pathId);
      if (certificate) issued.push(certificate);
    }
    return issued;
  }

  /**
   * Returns the student's certificate for a started path, issuing it first when
   * every course is COMPLETED. Returns null while the path is unfinished.
   */
  async issueIfCompleted(
    studentId: string,
    pathId: string,
  ): Promise<LearningPathCertificate | null> {
    const existing = await this.findCertificate(studentId, pathId);
    if (existing) return existing;

    const pathEnrollment = await this.prisma.learningPathEnrollment.findUnique({
      where: { studentId_pathId: { studentId, pathId } },
      include: {
        path: { select: { title: true, courses: { select: { courseId: true } } } },
      },
    });
    if (!pathEnrollment) return null;

    const { path } = pathEnrollment;
    const courseIds = path.courses.map((pathCourse) => pathCourse.courseId);
    if (!courseIds.length) return null;

    const completedCount = await this.prisma.enrollment.count({
      where: {
        studentId,
        courseId: { in: courseIds },
        status: EnrollmentStatus.COMPLETED,
      },
    });
    if (completedCount < courseIds.length) return null;

    const issuedAt = new Date();
    let certificate: LearningPathCertificate;
    try {
      certificate = await this.prisma.$transaction(async (tx) => {
        const created = await tx.learningPathCertificate.create({
          data: {
            id: `PATH-${uuidv4().replace(/-/g, '').slice(0, 12).toUpperCase()}`,
            studentId,
            pathId,
            pathTitle: path.title,
            issuedAt,
          },
        });
        await tx.learningPathEnrollment.update({
          where: { id: pathEnrollment.id },
          data: { completedAt: issuedAt },
        });
        return created;
      });
    } catch (error) {
      // Two courses finished at once: the other call issued it and notifies.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const winner = await this.findCertificate(studentId, pathId);
        if (winner) return winner;
      }
      throw error;
    }

    this.logger.log(`Path certificate issued: ${certificate.id} (student ${studentId}, path ${pathId})`);

    await this.notifications.notifyUser(
      studentId,
      NotificationType.CERTIFICATE_ISSUED,
      '🎓 Learning path completed!',
      `Congratulations! You completed every course in "${path.title}" and earned a path certificate.`,
      { certificateId: certificate.id, pathId },
    );

    return certificate;
  }

  /**
   * Renders the student's own path certificate. The PDF is generated on demand,
   * so a missing template never blocks issuing the certificate itself.
   */
  async getPdf(
    studentId: string,
    pathId: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const certificate = await this.prisma.learningPathCertificate.findUnique({
      where: { studentId_pathId: { studentId, pathId } },
      include: { student: { select: { name: true, stellarAddress: true } } },
    });
    if (!certificate) {
      throw new NotFoundException('You have not earned a certificate for this learning path');
    }

    const buffer = await this.pdfService.renderForCategory(PATH_CERTIFICATE_CATEGORY, {
      studentName: certificate.student.name ?? certificate.student.stellarAddress,
      courseTitle: certificate.pathTitle,
      certificateId: certificate.id,
      issuedAt: certificate.issuedAt,
    });
    return { buffer, filename: `certificate-${certificate.id}.pdf` };
  }

  private findCertificate(studentId: string, pathId: string) {
    return this.prisma.learningPathCertificate.findUnique({
      where: { studentId_pathId: { studentId, pathId } },
    });
  }
}
