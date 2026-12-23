import { DocumentBuilder, OpenAPIObject } from '@nestjs/swagger';

/**
 * Shared Swagger document config — used by main.ts and by the route smoke
 * test so both see the same tag list.
 */
export function buildSwaggerConfig(): Omit<OpenAPIObject, 'paths'> {
  return new DocumentBuilder()
    .setTitle('Hamplard API')
    .setDescription(
      'Backend API for Hamplard — Africa\'s practical skills online learning platform',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addTag('auth',         'Stellar wallet authentication')
    .addTag('users',        'User profiles and management')
    .addTag('courses',      'Course creation, approval, and browsing')
    .addTag('lessons',      'Lesson content and progress')
    .addTag('enrollments',  'Course enrollment and payments')
    .addTag('refunds',      'Refund requests and processing')
    .addTag('bundles',      'Course bundles')
    .addTag('assignments',  'Practical assignment submission and review')
    .addTag('certificates', 'Certificate issuance and verification')
    .addTag('certificate-templates', 'Admin certificate branding, layout, and signature templates')
    .addTag('events',       'On-chain Stellar event feed')
    .addTag('notifications','User notifications')
    .addTag('sms',          'SMS alerts and delivery status')
    .addTag('reports',      'Abuse reports on courses, comments, and profiles')
    .addTag('reviews',      'Course ratings and reviews')
    .addTag('health',       'Health check')
    .addTag('coupons',      'Discount coupon creation and validation')
    .addTag('disputes',     'Course and payment dispute management')
    .addTag('kyc',          'Instructor identity verification')
    .addTag('payouts',      'Instructor payout schedules and processing')
    .addTag('tags',         'Searchable tag management for courses')
    .addTag('feature-flags','Admin feature flag management and evaluation')
    .addTag('cron-monitor', 'Admin cron job run history and monitoring')
    .addTag('admin',        'Admin operations: impersonation, audit logs')
    .addTag('revenue',      'Revenue reports and analytics')
    .addTag('moderation',   'Content moderation and abuse handling')
    .build();
}
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Logger as PinoLogger } from 'nestjs-pino';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { initializeSentry } from './common/logging/sentry';
import { buildSwaggerConfig } from './swagger.config';
import { parseTrustProxy } from './common/config/env.util';
import { buildCorsOptions } from './common/config/cors.options';

async function bootstrap() {
  initializeSentry();
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // rawBody: true makes the unparsed request body available as req.rawBody
    // (Buffer), which WebhookSignatureMiddleware needs for HMAC-SHA256 signing.
    rawBody: true,
    bufferLogs: true,
  });
  app.useLogger(app.get(PinoLogger));

  const config = app.get(ConfigService);
  const port       = config.get<number>('PORT', 3000);
  const apiPrefix  = config.get<string>('API_PREFIX', 'api/v1');
  const corsOrigin = config.get<string>('CORS_ORIGIN', 'http://localhost:3001');
  const trustProxy = parseTrustProxy(config.get<unknown>('TRUST_PROXY'));

  // `req.ip` (used by RateLimitMiddleware) follows this setting.
  // Default false: do not trust X-Forwarded-For. See .env.example TRUST_PROXY.
  app.set('trust proxy', trustProxy);
  if (trustProxy !== false) {
    logger.log(`Express trust proxy enabled: ${JSON.stringify(trustProxy)}`);
  }

  app.use(helmet());

  app.enableCors(buildCorsOptions(corsOrigin));

  app.setGlobalPrefix(apiPrefix);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  const swaggerEnabled = config.get<string>('SWAGGER_ENABLED', 'false');
  const nodeEnv = config.get<string>('NODE_ENV', 'development');
  const isSwaggerEnabled = swaggerEnabled === 'true' || (nodeEnv !== 'production' && swaggerEnabled !== 'false');

  if (isSwaggerEnabled) {
    const swaggerConfig = buildSwaggerConfig();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
  }

  await app.listen(port);
  logger.log(`Hamplard API running on http://localhost:${port}/${apiPrefix}`);
  logger.log(`Swagger docs at http://localhost:${port}/docs`);
}

bootstrap();
