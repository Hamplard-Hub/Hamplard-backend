import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ImpersonationController } from './impersonation.controller';
import { ImpersonationService } from './impersonation.service';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

@Module({
  imports: [AuthModule],
  controllers: [ImpersonationController, DashboardController],
  providers: [ImpersonationService, DashboardService],
  exports: [ImpersonationService, DashboardService],
})
export class AdminModule {}
