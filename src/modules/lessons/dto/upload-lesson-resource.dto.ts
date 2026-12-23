import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Issue #499 — multipart body fields accompanying the `file` part. */
export class UploadLessonResourceDto {
  @ApiPropertyOptional({
    description: 'Display title. Defaults to the uploaded file name.',
    example: 'Sourdough pattern sheet',
    maxLength: 255,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;
}
