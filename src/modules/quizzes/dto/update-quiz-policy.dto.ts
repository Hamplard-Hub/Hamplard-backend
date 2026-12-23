import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min, ValidateIf } from 'class-validator';

export class UpdateQuizPolicyDto {
  @ApiPropertyOptional({
    description: 'Quiz pass threshold percentage (0–100)',
    minimum: 0,
    maximum: 100,
    example: 70,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(100)
  passThreshold?: number;

  @ApiPropertyOptional({
    description: 'Maximum allowed quiz attempts (null for unlimited)',
    nullable: true,
    minimum: 1,
    example: 3,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxAttempts?: number | null;

  @ApiPropertyOptional({
    description: 'Cooldown in minutes between quiz attempts (0 for none)',
    minimum: 0,
    example: 30,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  attemptCooldownMinutes?: number;
}
