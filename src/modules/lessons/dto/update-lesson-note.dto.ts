import { IsInt, IsString, Min, IsOptional } from 'class-validator';

export class UpdateLessonNoteDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  timestamp?: number;

  @IsOptional()
  @IsString()
  text?: string;
}
