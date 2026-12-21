import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
  Res,
} from '@nestjs/common';
import { PayoutsService } from './payouts.service';
import { PayoutQueryDto } from './dto/payout-query.dto';
import { CreatePayoutDto, UpdatePayoutStatusDto } from './dto/create-payout.dto';
import { UpdatePayoutScheduleDto } from './dto/update-payout-schedule.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';
import { Response } from 'express';

@Controller('payouts')
export class PayoutsController {
  constructor(private readonly payoutsService: PayoutsService) {}

  @UseGuards(JwtAuthGuard)
  @Get('earnings/export')
  async exportEarnings(
    @CurrentUser() user: { id: string; role: UserRole },
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Res() res?: Response,
  ) {
    const instructorId = user.id;
    const fromDate = from ? new Date(from) : undefined;
    const toDate = to ? new Date(to) : undefined;
    
    const csv = await this.payoutsService.exportEarningsCSV(instructorId, fromDate, toDate);
    
    // Return CSV file
    res.set({
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="earnings.csv"',
    });
    res.send(csv);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR)
  @Get('schedule')
  async getMySchedule(@CurrentUser('id') instructorId: string) {
    return this.payoutsService.getSchedule(instructorId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.INSTRUCTOR)
  @Put('schedule')
  async saveMySchedule(
    @CurrentUser('id') instructorId: string,
    @Body() dto: UpdatePayoutScheduleDto,
  ) {
    return this.payoutsService.saveSchedule(instructorId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Get('instructor/:instructorId/schedule')
  async getInstructorSchedule(@Param('instructorId') instructorId: string) {
    return this.payoutsService.getSchedule(instructorId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('instructor/:instructorId')
  async getInstructorPayoutHistory(
    @CurrentUser() user: { id: string; role: UserRole },
    @Param('instructorId') instructorId: string,
    @Query() query: PayoutQueryDto,
  ) {
    return this.payoutsService.getInstructorPayoutHistory(
      user,
      instructorId,
      query,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('instructor/:instructorId/balance')
  async getInstructorBalance(
    @CurrentUser() user: { id: string; role: UserRole },
    @Param('instructorId') instructorId: string,
  ) {
    return this.payoutsService.getInstructorBalance(user, instructorId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('instructor/:instructorId/statement')
  async exportPayoutStatement(
    @CurrentUser() user: { id: string; role: UserRole },
    @Param('instructorId') instructorId: string,
    @Query() query: PayoutQueryDto,
  ) {
    return this.payoutsService.exportPayoutStatement(
      user,
      instructorId,
      query,
    );
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Post()
  async createPayout(@Body() dto: CreatePayoutDto) {
    return this.payoutsService.createPayout(dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Patch(':id/status')
  async updatePayoutStatus(
    @Param('id') id: string,
    @Body() dto: UpdatePayoutStatusDto,
  ) {
    return this.payoutsService.updatePayoutStatus(id, dto);
  }
}
