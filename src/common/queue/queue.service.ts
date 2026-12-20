import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { plainToInstance } from 'class-transformer';
import { IsEmail, IsEnum, IsNotEmpty, IsString, MaxLength, validateSync } from 'class-validator';
import { NotificationType } from '@prisma/client';
import {
  NOTIFICATION_EMAIL_JOB,
  NOTIFICATION_EMAIL_QUEUE,
  DATA_EXPORT_JOB,
  DATA_EXPORT_QUEUE,
  CERTIFICATE_ISSUANCE_JOB,
  CERTIFICATE_ISSUANCE_QUEUE,
  DRIP_RESYNC_JOB,
  DRIP_RESYNC_QUEUE,
} from './queue.constants';

export class NotificationEmailJobData {
  @IsString()
  @IsNotEmpty()
  userId: string;

  @IsString()
  @IsNotEmpty()
  notificationId: string;

  @IsEmail()
  to: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  subject: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10000)
  text: string;

  @IsEnum(NotificationType)
  type: NotificationType;
}

export class DataExportJobData {
  @IsString()
  @IsNotEmpty()
  jobId: string;

  @IsString()
  @IsNotEmpty()
  userId: string;
}

export class CertificateIssuanceJobData {
  @IsString()
  @IsNotEmpty()
  studentId: string;

  @IsString()
  @IsNotEmpty()
  courseId: string;
}

export class DripResyncJobData {
  @IsString()
  @IsNotEmpty()
  courseId: string;

  @IsString()
  @IsNotEmpty()
  lessonId?: string;
}

export interface QueueJobStatus {
  id: string;
  queue: string;
  status: string;
  progress: number | object;
  attemptsMade: number;
  result: unknown;
  failedReason?: string;
}

@Injectable()
export class QueueService {
  constructor(
    @InjectQueue(NOTIFICATION_EMAIL_QUEUE)
    private readonly notificationEmailQueue: Queue<NotificationEmailJobData>,
    @InjectQueue(DATA_EXPORT_QUEUE)
    private readonly dataExportQueue: Queue<DataExportJobData>,
    @InjectQueue(CERTIFICATE_ISSUANCE_QUEUE)
    private readonly certificateIssuanceQueue: Queue<CertificateIssuanceJobData>,
    @InjectQueue(DRIP_RESYNC_QUEUE)
    private readonly dripResyncQueue: Queue<DripResyncJobData>,
  ) {}

  async enqueueNotificationEmail(payload: unknown) {
    const data = plainToInstance(NotificationEmailJobData, payload);
    const errors = validateSync(data, {
      whitelist: true,
      forbidNonWhitelisted: true,
      forbidUnknownValues: true,
    });
    if (errors.length) {
      throw new BadRequestException('Invalid notification email job payload');
    }

    const job = await this.notificationEmailQueue.add(NOTIFICATION_EMAIL_JOB, data);
    return { id: job.id as string, status: await job.getState() };
  }

  async getJobStatus(jobId: string, userId: string): Promise<QueueJobStatus> {
    const job = await this.notificationEmailQueue.getJob(jobId);
    if (!job) {
      throw new NotFoundException('Job not found');
    }

    if (job.data.userId !== userId) {
      throw new NotFoundException('Job not found');
    }

    return {
      id: job.id as string,
      queue: NOTIFICATION_EMAIL_QUEUE,
      status: await job.getState(),
      progress: job.progress as any,
      attemptsMade: job.attemptsMade,
      result: job.returnvalue,
      failedReason: job.failedReason,
    };
  }

  async enqueueDataExport(jobId: string, userId: string) {
    const data = new DataExportJobData();
    data.jobId = jobId;
    data.userId = userId;

    const job = await this.dataExportQueue.add(DATA_EXPORT_JOB, data);
    return { id: job.id as string, status: await job.getState() };
  }

  async enqueueCertificateIssuance(studentId: string, courseId: string) {
    const data = new CertificateIssuanceJobData();
    data.studentId = studentId;
    data.courseId = courseId;

    const job = await this.certificateIssuanceQueue.add(CERTIFICATE_ISSUANCE_JOB, data);
    return { id: job.id as string, status: await job.getState() };
  }

  async enqueueDripResync(courseId: string, lessonId?: string) {
    const data = new DripResyncJobData();
    data.courseId = courseId;
    if (lessonId) {
      data.lessonId = lessonId;
    }

    const job = await this.dripResyncQueue.add(DRIP_RESYNC_JOB, data);
    return { id: job.id as string, status: await job.getState() };
  }
}
