import { Module } from '@nestjs/common';
import { CoInstructorsController } from './co-instructors.controller';
import { CoInstructorsService } from './co-instructors.service';

@Module({
  controllers: [CoInstructorsController],
  providers: [CoInstructorsService],
  exports: [CoInstructorsService],
})
export class CoInstructorsModule {}
