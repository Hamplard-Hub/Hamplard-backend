// reviews.module.ts
import { Module } from '@nestjs/common';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';
import { EnrollmentsModule } from '../enrollments/enrollments.module';
import { CacheModule } from '../../common/cache/cache.module';

@Module({
  imports: [EnrollmentsModule, CacheModule],
  controllers: [ReviewsController],
  providers: [ReviewsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
