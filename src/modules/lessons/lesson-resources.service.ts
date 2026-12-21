import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import * as path from 'path';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CdnService } from '../uploads/cdn.service';
import { UploadsService } from '../uploads/uploads.service';
import { LessonsService } from './lessons.service';
import { DripScheduleService } from './drip-schedule.service';
import { LessonResourceRow, presentLessonResource } from './lesson-resource.presenter';

type Actor = { id?: string; stellarAddress?: string; role?: string };

/** Max resources per lesson — bounds storage and response size. */
export const MAX_RESOURCES_PER_LESSON = 25;
const MAX_TITLE_LENGTH = 255;

/**
 * Downloadable lesson resources (issue #499).
 *
 * Files live under courses/<courseId>/lessons/<lessonId>/resources/, which is a
 * *private* upload path: FilesController refuses it without a signature, and
 * signatures are only issued here after the same lesson access check used for
 * the lesson itself (free preview / enrollment + drip unlock), or to the course
 * owner / admin. A guessed URL is therefore useless.
 */
@Injectable()
export class LessonResourcesService {
  private readonly logger = new Logger(LessonResourcesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lessons: LessonsService,
    private readonly dripSchedule: DripScheduleService,
    private readonly uploads: UploadsService,
    private readonly cdn: CdnService,
  ) {}

  // ----------------------------------------------------------
  // MANAGE (course owner / admin)
  // ----------------------------------------------------------

  async upload(
    lessonId: string,
    file: Express.Multer.File | undefined,
    title: string | undefined,
    user: Actor,
  ) {
    if (!file) throw new BadRequestException('No file provided');
    const lesson = await this.lessons.verifyLessonOwnership(lessonId, user);

    const cleanTitle = this.resolveTitle(title, file.originalname);

    const count = await this.prisma.lessonResource.count({ where: { lessonId } });
    if (count >= MAX_RESOURCES_PER_LESSON) {
      throw new BadRequestException(
        `A lesson can have at most ${MAX_RESOURCES_PER_LESSON} resources`,
      );
    }

    // Validates size + MIME allow-list + magic bytes, scans for viruses, and
    // writes to the private lesson folder. Nothing is persisted on rejection.
    const detected = this.uploads.validateFile(file, 'document');
    const saved = await this.uploads.saveFile(
      file,
      `courses/${lesson.module.courseId}/lessons/${lessonId}/resources`,
      'private',
      'document',
    );

    try {
      const resource = await this.prisma.lessonResource.create({
        data: {
          lessonId,
          title: cleanTitle,
          url: saved.originUrl,
          fileName: this.safeFileName(file.originalname, detected.ext),
          size: file.size ?? file.buffer.length,
          type: detected.mime,
        },
      });
      return this.present(resource);
    } catch (error) {
      // Compensate: never leave a stored file with no record pointing at it.
      await this.removeStoredFile(saved.originUrl, 'upload rollback');
      throw error;
    }
  }

  async remove(lessonId: string, resourceId: string, user: Actor) {
    await this.lessons.verifyLessonOwnership(lessonId, user);

    // Scoped by lessonId so a resource id from another lesson/course cannot be
    // deleted through a lesson the caller happens to own.
    const resource = await this.prisma.lessonResource.findFirst({
      where: { id: resourceId, lessonId },
    });
    if (!resource) throw new NotFoundException('Resource not found');

    const stillReferenced = await this.prisma.$transaction(async (tx) => {
      await tx.lessonResource.delete({ where: { id: resource.id } });
      // Clear the deprecated mirror so it cannot resurrect the removed file.
      await tx.lesson.updateMany({
        where: { id: lessonId, resourceUrl: resource.url },
        data: { resourceUrl: null },
      });
      return (await tx.lessonResource.count({ where: { url: resource.url } })) > 0;
    });

    // DB first, file second: a failure leaves at worst an unreferenced file
    // (logged), never a record pointing at a missing file.
    if (!stillReferenced) {
      await this.removeStoredFile(resource.url, 'resource delete');
    }
    return { success: true, id: resource.id };
  }

  // ----------------------------------------------------------
  // READ (anyone who may view the lesson)
  // ----------------------------------------------------------

  async list(lessonId: string, user: Actor) {
    await this.assertCanDownload(lessonId, user);
    return this.listForViewer(lessonId);
  }

  /** Resources with short-lived signed download URLs. Caller must have passed the access check. */
  async listForViewer(lessonId: string) {
    const rows = await this.prisma.lessonResource.findMany({
      where: { lessonId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => this.present(row));
  }

  /**
   * Same rule as GET /lessons/:id for students (free preview, or enrolled and
   * drip-unlocked); the course owner and admins may always download.
   */
  async assertCanDownload(lessonId: string, user: Actor) {
    if (user.role === UserRole.ADMIN || user.role === UserRole.INSTRUCTOR) {
      try {
        await this.lessons.verifyLessonOwnership(lessonId, user);
        return;
      } catch (error) {
        if (error instanceof NotFoundException) throw error;
        // Not the owner: fall through to the student rules (an instructor may
        // also be enrolled in someone else's course).
      }
    }
    if (!user.id) throw new ForbiddenException('Authentication required');
    await this.dripSchedule.validateLessonAccess(user.id, lessonId);
  }

  // ----------------------------------------------------------
  // HELPERS
  // ----------------------------------------------------------

  private present(row: LessonResourceRow) {
    return presentLessonResource(row, this.cdn);
  }

  private async removeStoredFile(url: string, context: string) {
    const originPath = this.cdn.toUploadOriginPath(url);
    if (!originPath) return; // external URL: not ours to delete
    try {
      await this.uploads.deleteStoredFile(originPath);
    } catch (error: any) {
      this.logger.error(`Orphaned file ${originPath} (${context}): ${error?.message}`);
    }
  }

  private resolveTitle(title: string | undefined, originalName: string | undefined) {
    const fromBody = title?.trim();
    const fallback = originalName ? path.parse(path.basename(originalName)).name.trim() : '';
    const resolved = (fromBody || fallback).slice(0, MAX_TITLE_LENGTH);
    if (!resolved) throw new BadRequestException('A title is required');
    return resolved;
  }

  private safeFileName(originalName: string | undefined, ext: string) {
    const base = originalName ? path.parse(path.basename(originalName)).name : 'resource';
    const cleaned = base.replace(/[^\w.\- ]+/g, '_').slice(0, 100) || 'resource';
    return `${cleaned}${ext}`;
  }
}
