import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { CERTIFICATE_ISSUANCE_QUEUE } from '../../common/queue/queue.constants';
import { CertificatesService } from './certificates.service';
import { PathCertificatesService } from './path-certificates.service';

@Processor(CERTIFICATE_ISSUANCE_QUEUE)
export class CertificateIssuanceProcessor extends WorkerHost {
  private readonly logger = new Logger(CertificateIssuanceProcessor.name);

  constructor(
    private readonly certificatesService: CertificatesService,
    private readonly pathCertificates: PathCertificatesService,
  ) {
    super();
  }

  async process(job: Job<{ studentId: string; courseId: string }>): Promise<any> {
    const { studentId, courseId } = job.data;
    this.logger.log(`Processing certificate issuance job ${job.id} for student ${studentId}, course ${courseId}`);

    // Run both even if one fails, then fail the job so it is retried. Each is
    // idempotent, so the one that succeeded is not repeated.
    const [course, paths] = await Promise.allSettled([
      this.certificatesService.issueAutomatic(studentId, courseId),
      this.pathCertificates.issueForCompletedCourse(studentId, courseId),
    ]);
    if (course.status === 'rejected') throw course.reason;
    if (paths.status === 'rejected') throw paths.reason;
    return course.value;
  }
}
