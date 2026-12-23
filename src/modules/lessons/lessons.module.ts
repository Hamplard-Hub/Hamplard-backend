import { Module, forwardRef } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { LessonsController } from './lessons.controller';
import { LessonsService } from './lessons.service';
import { DripScheduleService } from './drip-schedule.service';
import { LessonResourcesService } from './lesson-resources.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { EnrollmentsModule } from '../enrollments/enrollments.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { UploadsModule } from '../uploads/uploads.module';
import { CertificatesModule } from '../certificates/certificates.module';
import { QueueModule } from '../../common/queue/queue.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    NotificationsModule,
    AnalyticsModule,
    UploadsModule,
    forwardRef(() => EnrollmentsModule),
    CertificatesModule,
    QueueModule,
  ],
  controllers: [LessonsController],
  providers: [LessonsService, DripScheduleService, LessonResourcesService],
  exports: [LessonsService, DripScheduleService, LessonResourcesService],
})
export class LessonsModule {}
