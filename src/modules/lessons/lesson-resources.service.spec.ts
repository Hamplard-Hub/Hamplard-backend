// drip-schedule.service has an unrelated broken import on main; stub it so these
// tests exercise only lesson-resource behaviour.
jest.mock('./drip-schedule.service', () => ({ DripScheduleService: class {} }));
jest.mock('clamscan', () => jest.fn());

import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { CdnService } from '../uploads/cdn.service';
import { UploadsService } from '../uploads/uploads.service';
import { LessonResourcesService, MAX_RESOURCES_PER_LESSON } from './lesson-resources.service';
import { LessonsController } from './lessons.controller';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(100)]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.alloc(50),
]);

const file = (over: Partial<Express.Multer.File> = {}): Express.Multer.File =>
  ({
    originalname: 'Pattern Sheet.pdf',
    mimetype: 'application/pdf',
    buffer: PDF,
    size: PDF.length,
    ...over,
  }) as Express.Multer.File;

describe('LessonResourcesService (#499)', () => {
  const instructor = { id: 'u-owner', stellarAddress: 'GOWNER', role: UserRole.INSTRUCTOR };
  const admin = { id: 'u-admin', role: UserRole.ADMIN };
  const student = { id: 'u-student', role: UserRole.STUDENT };

  let store: Map<string, Buffer>;
  let rows: any[];
  let prisma: any;
  let lessons: any;
  let drip: any;
  let service: LessonResourcesService;
  let uploads: UploadsService;
  let storage: any;

  beforeEach(() => {
    store = new Map();
    rows = [];
    let seq = 0;
    storage = {
      writeFile: jest.fn(async (p: string, b: Buffer) => void store.set(p, b)),
      deleteFile: jest.fn(async (p: string) => void store.delete(p)),
      readFile: jest.fn(),
      fileExists: jest.fn(),
      getFileSize: jest.fn(),
      getSignedUrl: jest.fn(),
      getPublicUrl: jest.fn(),
    };
    const config = new ConfigService({
      UPLOAD_DIR: './uploads',
      CDN_SIGNING_SECRET: 'secret',
      CDN_BASE_URL: 'https://cdn.test',
      CDN_ORIGIN_BASE_URL: 'http://localhost:3000',
      MAX_DOCUMENT_SIZE_MB: 1,
    });
    const cdn = new CdnService(config, {} as any);
    const virus = { scanFile: jest.fn().mockResolvedValue(undefined) };
    uploads = new UploadsService(config, cdn, virus as any, {} as any, {} as any, storage);

    const matches = (r: any, w: any) =>
      Object.entries(w).every(([k, v]) => (typeof v === 'object' ? true : r[k] === v));
    const model = {
      count: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where)).length),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: `r${++seq}`,
          createdAt: new Date(),
          fileName: null,
          size: null,
          type: null,
          ...data,
        };
        rows.push(row);
        return row;
      }),
      findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
      delete: jest.fn(async ({ where }: any) => {
        rows = rows.filter((r) => r.id !== where.id);
      }),
    };
    prisma = {
      lessonResource: model,
      lesson: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
    };
    lessons = {
      verifyLessonOwnership: jest.fn(async (_id: string, u: any) => {
        if (u.role !== UserRole.ADMIN && u.id !== 'u-owner') throw new ForbiddenException('nope');
        return { id: 'l1', module: { courseId: 'c1', id: 'm1' } };
      }),
    };
    drip = { validateLessonAccess: jest.fn().mockResolvedValue({ allowed: true }) };
    service = new LessonResourcesService(prisma, lessons, drip, uploads, cdn);
  });

  describe('upload', () => {
    it('stores the file privately and creates the record', async () => {
      const res = await service.upload('l1', file(), 'Pattern', instructor);
      expect(storage.writeFile).toHaveBeenCalledTimes(1);
      const [path] = storage.writeFile.mock.calls[0];
      expect(path).toMatch(/^courses\/c1\/lessons\/l1\/resources\/[0-9a-f-]+\.pdf$/);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        lessonId: 'l1',
        title: 'Pattern',
        type: 'application/pdf',
        size: PDF.length,
        fileName: 'Pattern Sheet.pdf',
      });
      expect(res).toMatchObject({
        id: rows[0].id,
        title: 'Pattern',
        size: PDF.length,
        type: 'application/pdf',
      });
    });

    it('returns a signed URL, never the stored reference', async () => {
      const res: any = await service.upload('l1', file(), undefined, instructor);
      expect(res.url).toBeUndefined();
      expect(res.downloadUrl).toContain('signature=');
      expect(res.downloadUrl).toContain('expires=');
      expect(res.title).toBe('Pattern Sheet'); // defaults to file name
    });

    it('attaches multiple resources to one lesson', async () => {
      await service.upload('l1', file(), 'One', instructor);
      await service.upload('l1', file(), 'Two', instructor);
      await service.upload('l1', file(), 'Three', admin);
      expect(rows.map((r) => r.title)).toEqual(['One', 'Two', 'Three']);
      expect(new Set(rows.map((r) => r.url)).size).toBe(3);
    });

    it('rejects a disallowed file type without writing or persisting anything', async () => {
      await expect(
        service.upload(
          'l1',
          file({ mimetype: 'video/mp4', buffer: MP4, size: MP4.length }),
          't',
          instructor,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(storage.writeFile).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
    });

    it('rejects content that does not match its claimed MIME type', async () => {
      await expect(
        service.upload('l1', file({ buffer: MP4, size: MP4.length }), 't', instructor),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(rows).toHaveLength(0);
    });

    it('rejects oversized files (MAX_DOCUMENT_SIZE_MB=1)', async () => {
      const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(1024 * 1024 + 1)]);
      await expect(
        service.upload('l1', file({ buffer: big, size: big.length }), 't', instructor),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(storage.writeFile).not.toHaveBeenCalled();
    });

    it('rejects a missing file', async () => {
      await expect(service.upload('l1', undefined, 't', instructor)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('denies users who do not manage the lesson, before touching storage', async () => {
      await expect(
        service.upload('l1', file(), 't', { id: 'u-other', role: UserRole.INSTRUCTOR }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(storage.writeFile).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
    });

    it('caps the number of resources per lesson', async () => {
      for (let i = 0; i < MAX_RESOURCES_PER_LESSON; i++)
        rows.push({ id: `x${i}`, lessonId: 'l1', url: `/u/${i}` });
      await expect(service.upload('l1', file(), 't', instructor)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(storage.writeFile).not.toHaveBeenCalled();
    });

    it('removes the stored file when persisting the record fails (no orphan)', async () => {
      prisma.lessonResource.create.mockRejectedValueOnce(new Error('db down'));
      await expect(service.upload('l1', file(), 't', instructor)).rejects.toThrow('db down');
      expect(storage.deleteFile).toHaveBeenCalledTimes(1);
      expect(store.size).toBe(0);
    });

    it('leaves no record when the storage write fails', async () => {
      storage.writeFile.mockRejectedValueOnce(new Error('s3 down'));
      await expect(service.upload('l1', file(), 't', instructor)).rejects.toThrow('s3 down');
      expect(rows).toHaveLength(0);
    });
  });

  describe('remove', () => {
    const seed = async () => (await service.upload('l1', file(), 'R', instructor)) as any;

    it('deletes the record and the stored file', async () => {
      const r = await seed();
      await expect(service.remove('l1', r.id, instructor)).resolves.toEqual({
        success: true,
        id: r.id,
      });
      expect(rows).toHaveLength(0);
      expect(store.size).toBe(0);
    });

    it('clears the deprecated lesson.resourceUrl mirror in the same transaction', async () => {
      const r = await seed();
      await service.remove('l1', r.id, instructor);
      expect(prisma.lesson.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'l1',
          resourceUrl: expect.stringMatching(/^\/uploads\/courses\/c1\/lessons\/l1\/resources\//),
        },
        data: { resourceUrl: null },
      });
    });

    it('is 404 for an unknown resource and for a resource of another lesson', async () => {
      const r = await seed();
      await expect(service.remove('l1', 'nope', instructor)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(service.remove('l-other', r.id, admin)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(rows).toHaveLength(1);
    });

    it('denies non-owners and leaves record and file in place', async () => {
      const r = await seed();
      await expect(
        service.remove('l1', r.id, { id: 'u-other', role: UserRole.INSTRUCTOR }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(rows).toHaveLength(1);
      expect(store.size).toBe(1);
    });

    it('keeps the file if another record still references it', async () => {
      const r = await seed();
      rows.push({ id: 'dup', lessonId: 'l2', url: rows[0].url });
      await service.remove('l1', r.id, instructor);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it('still succeeds (and logs) when the storage delete fails; the record is gone', async () => {
      const r = await seed();
      storage.deleteFile.mockRejectedValueOnce(new Error('s3 down'));
      await expect(service.remove('l1', r.id, instructor)).resolves.toMatchObject({
        success: true,
      });
      expect(rows).toHaveLength(0);
    });

    it('does not try to delete external (non-upload) URLs', async () => {
      rows.push({ id: 'ext', lessonId: 'l1', url: 'https://example.com/guide.pdf' });
      await service.remove('l1', 'ext', instructor);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
    });
  });

  describe('download access (same rules as the lesson)', () => {
    beforeEach(async () => {
      await service.upload('l1', file(), 'R', instructor);
    });

    it('lets an enrolled/unlocked student list resources with signed URLs', async () => {
      const list: any[] = await service.list('l1', student);
      expect(drip.validateLessonAccess).toHaveBeenCalledWith('u-student', 'l1');
      expect(list).toHaveLength(1);
      expect(list[0].downloadUrl).toContain('signature=');
      expect(list[0].url).toBeUndefined();
    });

    it('denies users without lesson access and returns nothing', async () => {
      drip.validateLessonAccess.mockRejectedValue(new ForbiddenException('You must be enrolled'));
      await expect(service.list('l1', student)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.lessonResource.findMany).not.toHaveBeenCalled();
    });

    it('denies a drip-locked lesson', async () => {
      drip.validateLessonAccess.mockRejectedValue(
        new ForbiddenException({ error: 'Lesson Locked' }),
      );
      await expect(service.list('l1', student)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lets the course owner and admins list without enrollment', async () => {
      await expect(service.list('l1', instructor)).resolves.toHaveLength(1);
      await expect(service.list('l1', admin)).resolves.toHaveLength(1);
      expect(drip.validateLessonAccess).not.toHaveBeenCalled();
    });

    it('treats another instructor as a student (needs enrollment)', async () => {
      drip.validateLessonAccess.mockRejectedValue(new ForbiddenException('You must be enrolled'));
      await expect(
        service.list('l1', { id: 'u-other', role: UserRole.INSTRUCTOR }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('propagates 404 for an unknown lesson to owners/admins', async () => {
      lessons.verifyLessonOwnership.mockRejectedValue(new NotFoundException('Lesson not found'));
      await expect(service.list('nope', admin)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('requires an authenticated user id', async () => {
      await expect(service.list('l1', {} as any)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('stored private path cannot be fetched without a signature (private upload path)', () => {
      const { isPrivateUploadPath } = jest.requireActual('../uploads/uploads.service');
      expect(isPrivateUploadPath(rows[0].url.replace('/uploads/', ''))).toBe(true);
    });
  });
});

describe('LessonsController resource routes (#499)', () => {
  it('requires auth on the controller and instructor/admin on write routes', () => {
    expect(Reflect.getMetadata('__guards__', LessonsController)).toContain(JwtAuthGuard);
    for (const name of ['uploadResource', 'deleteResource'] as const) {
      const handler = LessonsController.prototype[name];
      expect(Reflect.getMetadata('__guards__', handler)).toContain(RolesGuard);
      expect([...Reflect.getMetadata('roles', handler)].sort()).toEqual(
        [UserRole.ADMIN, UserRole.INSTRUCTOR].sort(),
      );
    }
    expect(Reflect.getMetadata('path', LessonsController.prototype.uploadResource)).toBe(
      ':id/resources',
    );
    expect(Reflect.getMetadata('path', LessonsController.prototype.deleteResource)).toBe(
      ':id/resources/:resourceId',
    );
    expect(Reflect.getMetadata('path', LessonsController.prototype.listResources)).toBe(
      ':id/resources',
    );
  });
});
