import {
  IsString, IsNotEmpty, IsOptional, IsNumber, Min,
  IsArray, ArrayMinSize, ArrayUnique,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Issue #479 — body for PATCH /bundles/:id. Every field is optional; only the
 * fields sent are changed. `courseIds`, when sent, replaces the bundle's
 * course list. The price rule from creation still applies to the result.
 */
export class UpdateBundleDto {
  @ApiPropertyOptional({ example: 'Tailoring Starter Pack' })
  @IsOptional() @IsString() @IsNotEmpty()
  title?: string;

  @ApiPropertyOptional()
  @IsOptional() @IsString()
  description?: string;

  @ApiPropertyOptional({
    description: 'Replaces the courses in this bundle (at least 2, all owned by the bundle instructor)',
    type: [String],
  })
  @IsOptional()
  @IsArray() @ArrayMinSize(2) @ArrayUnique()
  @IsString({ each: true })
  courseIds?: string[];

  @ApiPropertyOptional({ example: 69.99, description: 'Bundle price in USDC — must be less than the sum of the individual course prices' })
  @IsOptional() @IsNumber() @Min(0)
  price?: number;

  @ApiPropertyOptional()
  @IsOptional() @IsString()
  thumbnailUrl?: string;
}
