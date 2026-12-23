import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';

/** Issue #476 — body for PATCH /courses/:id/platform-fee (admin only). */
export class SetPlatformFeeDto {
  @ApiProperty({
    description: 'Platform fee taken from each sale of this course, as a whole percentage.',
    example: 15,
    minimum: 0,
    maximum: 100,
  })
  @IsInt()
  @Min(0)
  @Max(100)
  platformFeePercent: number;
}
