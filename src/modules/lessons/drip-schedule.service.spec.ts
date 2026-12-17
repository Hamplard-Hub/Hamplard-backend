import { Test, TestingModule } from '@nestjs/testing';
import { DripScheduleService } from './drip-schedule.service';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

describe('DripScheduleService', () => {
  let service: DripScheduleService;
  let prisma: any;
  let notifications: any;
  let resyncQueue: any;

  const MAX_NOTIFICATION_ATTEMPTS = 5;

  beforeEach(async () => {
    prisma = {
      lessonUnlock: {
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      enrollment: {
        findMany: jest.fn(),
      },
      lesson: {
        findMany: jest.fn(),
      },
      course: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      $transaction: jest.fn((cb: any) => cb(prisma)),
    };

    notifications = {
      sendLessonUnlockedNotification: jest.fn(),
      notifyLessonUnlocked: jest.fn(),
    };

    resyncQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DripScheduleService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationsService, useValue: notifications },
        { provide: getQueueToken('drip-resync'), useValue: resyncQueue },
      ],
    }).compile();

    service = module.get<DripScheduleService>(DripScheduleService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('notifyNewlyUnlockedLessons', () => {
    const makeRow = (id: string, attempts = 0) => ({
      id,
      notifiedAt: null,
      notificationAttempts: attempts,
      lastNotificationAttemptAt: null,
      enrollment: {
        userId: `user-${id}`,
        courseId: `course-${id}`,
      },
      lesson: {
        id: `lesson-${id}`,
        title: `Lesson ${id}`,
      },
    });

    it('increments attempts and sets lastNotificationAttemptAt for a failing row while notifying a successful row', async () => {
      const failingRow = makeRow('1');
      const successRow = makeRow('2');

      prisma.lessonUnlock.findMany
        .mockResolvedValueOnce([failingRow, successRow])
        .mockResolvedValueOnce([]);

      const notifyFn =
        notifications.sendLessonUnlockedNotification ??
        notifications.notifyLessonUnlocked;

      notifyFn.mockImplementation(async (payload: any) => {
        const rowId = payload?.lessonUnlockId ?? payload?.id ?? payload?.rowId;
        if (rowId === '1' || payload?.userId === 'user-1') {
          throw new Error('User deleted');
        }
        return undefined;
      });

      await service.notifyNewlyUnlockedLessons();

      // Failing row: attempts incremented, lastNotificationAttemptAt set, notifiedAt NOT set
      const failingUpdate = prisma.lessonUnlock.update.mock.calls.find(
        ([args]: any[]) => args.where?.id === '1',
      );
      expect(failingUpdate).toBeDefined();
      expect(failingUpdate[0].data.notificationAttempts).toEqual({ increment: 1 });
      expect(failingUpdate[0].data.lastNotificationAttemptAt).toBeInstanceOf(Date);
      expect(failingUpdate[0].data.notifiedAt).toBeUndefined();

      // Successful row: notifiedAt set
      const successUpdate = prisma.lessonUnlock.update.mock.calls.find(
        ([args]: any[]) => args.where?.id === '2',
      );
      expect(successUpdate).toBeDefined();
      expect(successUpdate[0].data.notifiedAt).toBeInstanceOf(Date);
    });

    it('excludes rows that reached MAX_NOTIFICATION_ATTEMPTS from the query and does not block later rows', async () => {
      const exhaustedRow = makeRow('1', MAX_NOTIFICATION_ATTEMPTS);
      const laterRow = makeRow('2', 0);

      prisma.lessonUnlock.findMany
        .mockResolvedValueOnce([laterRow])
        .mockResolvedValueOnce([]);

      const notifyFn =
        notifications.sendLessonUnlockedNotification ??
        notifications.notifyLessonUnlocked;
      notifyFn.mockResolvedValue(undefined);

      await service.notifyNewlyUnlockedLessons();

      // Query must filter out rows at/above MAX_NOTIFICATION_ATTEMPTS
      const queryArgs = prisma.lessonUnlock.findMany.mock.calls[0][0];
      expect(queryArgs.where).toBeDefined();
      expect(queryArgs.where.notifiedAt).toBeNull();
      expect(queryArgs.where.notificationAttempts).toEqual({
        lt: MAX_NOTIFICATION_ATTEMPTS,
      });

      // Exhausted row should not be selected or updated
      const exhaustedUpdate = prisma.lessonUnlock.update.mock.calls.find(
        ([args]: any[]) => args.where?.id === '1',
      );
      expect(exhaustedUpdate).toBeUndefined();

      // Later row still gets notified
      const laterUpdate = prisma.lessonUnlock.update.mock.calls.find(
        ([args]: any[]) => args.where?.id === '2',
      );
      expect(laterUpdate).toBeDefined();
      expect(laterUpdate[0].data.notifiedAt).toBeInstanceOf(Date);
    });

    it('loops until no due rows remain (bounded)', async () => {
      const rowA = makeRow('1');
      const rowB = makeRow('2');

      prisma.lessonUnlock.findMany
        .mockResolvedValueOnce([rowA])
        .mockResolvedValueOnce([rowB])
        .mockResolvedValueOnce([]);

      const notifyFn =
        notifications.sendLessonUnlockedNotification ??
        notifications.notifyLessonUnlocked;
      notifyFn.mockResolvedValue(undefined);

      await service.notifyNewlyUnlockedLessons();

      expect(prisma.lessonUnlock.findMany).toHaveBeenCalledTimes(3);
      expect(notifyFn).toHaveBeenCalledTimes(2);
    });
  });

  describe('configureCourseDrip', () => {
    it('enqueues a resync job and does not call calculateAndSyncUnlockSchedule synchronously', async () => {
      const syncSpy = jest
        .spyOn(service as any, 'calculateAndSyncUnlockSchedule')
        .mockResolvedValue(undefined);

      prisma.course.findUnique.mockResolvedValue({
        id: 'course-1',
        dripEnabled: true,
      });
      prisma.course.update.mockResolvedValue({ id: 'course-1' });

      await service.configureCourseDrip('course-1', {
        dripEnabled: true,
        dripIntervalDays: 7,
      } as any);

      expect(resyncQueue.add).toHaveBeenCalledTimes(1);
      expect(resyncQueue.add).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ courseId: 'course-1' }),
        expect.any(Object),
      );
      expect(syncSpy).not.toHaveBeenCalled();
    });
  });

  describe('configureLessonDrip', () => {
    it('enqueues a resync job and does not call calculateAndSyncUnlockSchedule synchronously', async () => {
      const syncSpy = jest
        .spyOn(service as any, 'calculateAndSyncUnlockSchedule')
        .mockResolvedValue(undefined);

      prisma.lesson.findUnique = jest.fn().mockResolvedValue({
        id: 'lesson-1',
        courseId: 'course-1',
      });
      prisma.lesson.update = jest.fn().mockResolvedValue({ id: 'lesson-1' });

      await service.configureLessonDrip('lesson-1', {
        dripEnabled: true,
        dripOffsetDays: 3,
      } as any);

      expect(resyncQueue.add).toHaveBeenCalledTimes(1);
      expect(resyncQueue.add).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ courseId: 'course-1' }),
        expect.any(Object),
      );
      expect(syncSpy).not.toHaveBeenCalled();
    });
  });
});