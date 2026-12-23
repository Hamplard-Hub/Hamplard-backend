import { Module, NestModule, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TerminusModule } from '@nestjs/terminus';

import { PrismaModule }  from './common/prisma/prisma.module';
import { StellarModule } from './common/stellar/stellar.module';
import { CacheModule }   from './common/cache/cache.module';
import { QueueModule }   from './common/queue/queue.module';
import { RedisRateLimitModule } from './common/redis-rate-limit/redis-rate-limit.module';
import { AuthUserCacheModule } from './common/auth-user/auth-user-cache.module';
import { SchedulingModule } from './common/scheduling/scheduling.module';
import { RateLimitMiddleware } from './common/middleware/rate-limit.middleware';
import { WebhookSignatureMiddleware } from './common/middleware/webhook-signature.middleware';
import { RoleThrottlerGuard } from './common/guards/role-throttler.guard';
import { validate, AppConfigModule } from './common/config';
import { LoggerModule } from './common/logging/logger.module';

import { AuthCleanupModule } from './modules/auth/auth-cleanup.module';
import { AuthModule }         from './modules/auth/auth.module';
import { UsersModule }        from './modules/users/users.module';
import { CoursesModule }      from './modules/courses/courses.module';
import { LessonsModule }      from './modules/lessons/lessons.module';
import { EnrollmentsModule }  from './modules/enrollments/enrollments.module';
import { AssignmentsModule }  from './modules/assignments/assignments.module';
import { CertificatesModule } from './modules/certificates/certificates.module';
import { EventsModule }       from './modules/events/events.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { DiscussionsModule }  from './modules/discussions/discussions.module';
import { HealthModule }       from './modules/health/health.module';
import { QuizzesModule }      from './modules/quizzes/quizzes.module';
import { ExamsModule }        from './modules/exams/exams.module';
import { LiveSessionsModule } from './modules/live-sessions/live-sessions.module';
import { PayoutsModule }      from './modules/payouts/payouts.module';
import { ReportsModule }      from './modules/reports/reports.module';
import { ReviewsModule }      from './modules/reviews/reviews.module';
import { AdminModule }        from './modules/admin/admin.module';
// Issue #459 — ModerationModule is the single registered reporting/moderation
// workflow and queue. The legacy abuse-report endpoints (ReportsController)
// have been removed/redirected to /moderation/flags.
import { ModerationModule }   from './modules/moderation/moderation.module';
import { GamificationModule } from './modules/gamification/gamification.module';
import { SearchModule } from './modules/search/search.module';
import { ReferralsModule }    from './modules/referrals/referrals.module';
import { AuditLogModule }     from './modules/audit-log/audit-log.module';
import { AnalyticsModule }    from './modules/analytics/analytics.module';
import { BackupsModule }      from './modules/backups/backups.module';
import { UploadsModule }      from './modules/uploads/uploads.module';
import { TagsModule }         from './modules/tags/tags.module';
import { LearningPathsModule } from './modules/learning-paths/learning-paths.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { BadgesModule } from './modules/badges/badges.module';
import { PrivacyModule } from './modules/privacy/privacy.module';
import { QuestionsModule } from './modules/lessons/questions.module';
import { CouponsModule }      from './modules/coupons/coupons.module';
import { BundlesModule }      from './modules/bundles/bundles.module';
import { DisputesModule }     from './modules/disputes/disputes.module';
import { WaitlistsModule }    from './modules/waitlists/waitlists.module';
import { CoInstructorsModule } from './modules/co-instructors/co-instructors.module';
import { FeatureFlagsModule } from './modules/feature-flags/feature-flags.module';
import { CronMonitorModule }  from './modules/cron-monitor/cron-monitor.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
      validate,
    }),
    AppConfigModule,
    LoggerModule,

    ScheduleModule.forRoot(),
    TerminusModule,
    PrismaModule,
    StellarModule,
    CacheModule,
    QueueModule,
    RedisRateLimitModule,
    AuthUserCacheModule,
    SchedulingModule,

    AuthModule,
    AuthCleanupModule,
    UsersModule,
    CoursesModule,
    LessonsModule,
    EnrollmentsModule,
    AssignmentsModule,
    CertificatesModule,
    EventsModule,
    NotificationsModule,
    DiscussionsModule,
    HealthModule,
    QuizzesModule,
    ExamsModule,
    LiveSessionsModule,
    PayoutsModule,
    // Issue #459 — ReportsModule is retained only for the unrelated
    // analytics/report controllers; abuse reporting lives in ModerationModule.
    ReportsModule,
    ReviewsModule,
    AdminModule,
    ModerationModule,
    GamificationModule,
    SearchModule,
    ReferralsModule,
    AuditLogModule,
    AnalyticsModule,
    BackupsModule,
    UploadsModule,
    TagsModule,
    LearningPathsModule,
    WishlistModule,
    BadgesModule,
    PrivacyModule,
    QuestionsModule,
    CouponsModule,
    BundlesModule,
    DisputesModule,
    WaitlistsModule,
    CoInstructorsModule,
    FeatureFlagsModule,
    CronMonitorModule,
  ],
  providers: [
    // Issue #72 — role-based throttling runs before every route's own guards
    { provide: APP_GUARD, useClass: RoleThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // Issue #71 — global per-IP rate limiting (runs before all guards)
    consumer.apply(RateLimitMiddleware).forRoutes('*');

    // Webhook HMAC-SHA256 signature verification.
    // Exclusions are registered here (guards run after middleware, so a skip
    // decorator cannot bypass verification). Also mirrored in
    // WEBHOOK_SIGNATURE_EXCLUDE_PATHS (default webhooks/ping).
    consumer
      .apply(WebhookSignatureMiddleware)
      .exclude({ path: 'webhooks/ping', method: RequestMethod.ALL })
      .forRoutes('webhooks');
  }
}import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { buildSwaggerConfig } from './swagger.config';
import { PrismaService } from './common/prisma/prisma.service';

import { CouponsModule } from './modules/coupons/coupons.module';
import { CouponsController } from './modules/coupons/coupons.controller';
import { CouponsService } from './modules/coupons/coupons.service';
import { BundlesModule } from './modules/bundles/bundles.module';
import { BundlesController } from './modules/bundles/bundles.controller';
import { BundlesService } from './modules/bundles/bundles.service';
import { DisputesModule } from './modules/disputes/disputes.module';
import { DisputesController } from './modules/disputes/disputes.controller';
import { DisputesService } from './modules/disputes/disputes.service';
import { FeatureFlagsModule } from './modules/feature-flags/feature-flags.module';
import { FeatureFlagsController } from './modules/feature-flags/feature-flags.controller';
import { FeatureFlagsService } from './modules/feature-flags/feature-flags.service';
import { CronMonitorModule } from './modules/cron-monitor/cron-monitor.module';
import { CronMonitorController } from './modules/cron-monitor/cron-monitor.controller';
import { CronMonitorService } from './modules/cron-monitor/cron-monitor.service';
import { CronMonitorScheduler } from './modules/cron-monitor/cron-monitor.scheduler';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { SmsController } from './modules/notifications/sms.controller';
import { SmsService } from './modules/notifications/sms.service';

describe('AppModule route smoke test', () => {
  it('imports the coupons, bundles, disputes, feature-flags and cron-monitor modules', () => {
    const imports = Reflect.getMetadata('imports', AppModule);
    expect(imports).toEqual(
      expect.arrayContaining([
        CouponsModule,
        BundlesModule,
        DisputesModule,
        FeatureFlagsModule,
        CronMonitorModule,
        NotificationsModule,
      ]),
    );
  });

  it('registers the cron-monitor scheduler so housekeeping crons run', () => {
    const providers = Reflect.getMetadata('providers', CronMonitorModule);
    expect(providers).toContain(CronMonitorScheduler);
  });

  describe('Swagger document', () => {
    let app: INestApplication;
    let document: OpenAPIObject;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [
          CouponsController,
          BundlesController,
          DisputesController,
          FeatureFlagsController,
          CronMonitorController,
          SmsController,
        ],
        providers: [
          { provide: PrismaService, useValue: {} },
          { provide: CouponsService, useValue: {} },
          { provide: BundlesService, useValue: {} },
          { provide: DisputesService, useValue: {} },
          { provide: FeatureFlagsService, useValue: {} },
          { provide: CronMonitorService, useValue: {} },
          { provide: SmsService, useValue: {} },
        ],
      }).compile();

      app = moduleRef.createNestApplication();
      await app.init();
      document = SwaggerModule.createDocument(app, buildSwaggerConfig());
    });

    afterAll(async () => {
      await app.close();
    });

    it.each([
      '/coupons',
      '/bundles',
      '/disputes',
      '/feature-flags',
      '/cron-monitor/runs',
      '/notifications/sms/send',
      '/notifications/sms/{id}/status',
      '/notifications/sms/callback',
    ])('lists %s', (path) => {
      expect(document.paths[path]).toBeDefined();
    });

    it.each(['coupons', 'bundles', 'disputes', 'feature-flags', 'cron-monitor', 'sms'])(
      'declares the %s tag',
      (tag) => {
        expect(document.tags.map((t) => t.name)).toContain(tag);
      },
    );
  });
});
