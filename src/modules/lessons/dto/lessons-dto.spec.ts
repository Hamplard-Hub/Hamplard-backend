import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { UpdateLessonThumbnailDto } from './update-lesson-thumbnail.dto';
import { CompleteLessonDto } from './complete-lesson.dto';
import { RecordLessonProgressDto } from './record-lesson-progress.dto';
import { CreateLessonDto } from './create-lesson.dto';

describe('Lessons DTO Validation', () => {
  it('validates UpdateLessonThumbnailDto requires non-empty thumbnailUrl', async () => {
    const valid = plainToInstance(UpdateLessonThumbnailDto, { thumbnailUrl: 'https://example.com/pic.jpg' });
    expect(await validate(valid)).toHaveLength(0);

    const empty = plainToInstance(UpdateLessonThumbnailDto, { thumbnailUrl: '' });
    expect(await validate(empty)).not.toHaveLength(0);
  });

  it('validates CompleteLessonDto', async () => {
    const valid = plainToInstance(CompleteLessonDto, { enrollmentId: 'e-1', watchedSecs: 120 });
    expect(await validate(valid)).toHaveLength(0);

    const missingEnrollment = plainToInstance(CompleteLessonDto, { watchedSecs: 120 });
    expect(await validate(missingEnrollment)).not.toHaveLength(0);

    const negativeWatched = plainToInstance(CompleteLessonDto, { enrollmentId: 'e-1', watchedSecs: -5 });
    expect(await validate(negativeWatched)).not.toHaveLength(0);
  });

  it('validates RecordLessonProgressDto requires positive watchedSecs', async () => {
    const valid = plainToInstance(RecordLessonProgressDto, { enrollmentId: 'e-1', watchedSecs: 300 });
    expect(await validate(valid)).toHaveLength(0);

    const missingWatched = plainToInstance(RecordLessonProgressDto, { enrollmentId: 'e-1' });
    expect(await validate(missingWatched)).not.toHaveLength(0);
  });

  describe('CreateLessonDto quiz policy fields (#486)', () => {
    const base = { moduleId: 'mod-1', title: 'Quiz Lesson', position: 1 };

    it('accepts valid passThreshold (0-100), maxAttempts (>=1 or null), and attemptCooldownMinutes (>=0)', async () => {
      const valid = plainToInstance(CreateLessonDto, {
        ...base,
        passThreshold: 0,
        maxAttempts: 1,
        attemptCooldownMinutes: 0,
      });
      expect(await validate(valid)).toHaveLength(0);

      const unlimited = plainToInstance(CreateLessonDto, {
        ...base,
        passThreshold: 100,
        maxAttempts: null,
        attemptCooldownMinutes: 60,
      });
      expect(await validate(unlimited)).toHaveLength(0);
    });

    it('rejects out-of-range or null passThreshold, invalid maxAttempts, and negative cooldown', async () => {
      expect(
        await validate(plainToInstance(CreateLessonDto, { ...base, passThreshold: -1 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateLessonDto, { ...base, passThreshold: 101 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateLessonDto, { ...base, passThreshold: null })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateLessonDto, { ...base, maxAttempts: 0 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateLessonDto, { ...base, attemptCooldownMinutes: -5 })),
      ).not.toHaveLength(0);
      expect(
        await validate(plainToInstance(CreateLessonDto, { ...base, attemptCooldownMinutes: null })),
      ).not.toHaveLength(0);
    });
  });
});
