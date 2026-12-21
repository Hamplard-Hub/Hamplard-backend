import { IsInt, IsString, Min } from 'class-validator';

export class CreateLessonNoteDto {
  @IsInt()
  @Min(0)
  timestamp: number; // seconds offset in video

  @IsString()
  text: string;
}
