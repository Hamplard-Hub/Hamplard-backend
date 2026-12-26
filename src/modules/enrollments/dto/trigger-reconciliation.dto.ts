import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsOptional, IsUUID } from 'class-validator';

export class TriggerReconciliationDto {
  @ApiPropertyOptional({
    description:
      'Restrict the run to these course IDs. Omit to check all recently active courses.',
    type: [String],
  })
  @IsArray()
  @IsUUID('4', { each: true })
  @IsOptional()
  courseIds?: string[];
}
