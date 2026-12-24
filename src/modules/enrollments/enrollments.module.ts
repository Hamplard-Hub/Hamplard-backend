import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EnrollmentsController } from './enrollments.controller';
import { EnrollmentsService } from './enrollments.service';
import { RefundsController } from './refunds.controller';
import { RefundsService } from './refunds.service';
import { FraudDetectionService } from './fraud-detection.service';
import { EnrollmentExpiryRemindersService } from './enrollment-expiry-reminders.service';
import { EnrollmentReconciliationService } from './enrollment-reconciliation.service';
import { EnrollmentReconciliationController } from './enrollment-reconciliation.controller';
import { SchedulingModule } from '../../common/scheduling/scheduling.module';
import { FraudController } from './fraud.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { LessonsModule } from '../lessons/lessons.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { FeeCalculatorModule } from '../billing/fee-calculator.module';

@Module({
  imports: [
    ConfigModule,
    SchedulingModule,
    AnalyticsModule,
    NotificationsModule,
    InvoicesModule,
    ReferralsModule,
    FeeCalculatorModule,
    forwardRef(() => LessonsModule),
  ],
  controllers: [
    EnrollmentsController,
    RefundsController,
    FraudController,
    EnrollmentReconciliationController,
  ],
  providers: [
    EnrollmentsService,
    RefundsService,
    FraudDetectionService,
    EnrollmentExpiryRemindersService,
    EnrollmentReconciliationService,
  ],
  exports: [EnrollmentsService, RefundsService, FraudDetectionService],
})
export class EnrollmentsModule {}
