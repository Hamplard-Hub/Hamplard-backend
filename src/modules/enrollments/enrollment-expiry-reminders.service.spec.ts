import { ExpiryReminderStage, ExpiryReminderStatus, NotificationType } from '@prisma/client';
import {
  CLAIM_LEASE_MS,
  dueStage,
  EnrollmentExpiryRemindersService,
  MAX_ATTEMPTS,
  REMINDER_LOCK_NAME,
} from './enrollment-expiry-reminders.service';
import { StellarService } from '../../common/stellar/stellar.service';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2027-01-10T12:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('dueStage', () => {
  it('is null for unknown/invalid expiry', () => {
    expect(dueStage(null, NOW)).toBeNull();
    expect(dueStage(undefined, NOW)).toBeNull();
    expect(dueStage(new Date('nope'), NOW)).toBeNull();
  });
  it('is null outside the 7-day window', () => {
    expect(dueStage(at(7 * DAY + 1000), NOW)).toBeNull();
    expect(dueStage(at(30 * DAY), NOW)).toBeNull();
  });
  it('is SEVEN_DAYS from 7 days out until 1 day out', () => {
    expect(dueStage(at(7 * DAY), NOW)).toBe(ExpiryReminderStage.SEVEN_DAYS);
    expect(dueStage(at(3 * DAY), NOW)).toBe(ExpiryReminderStage.SEVEN_DAYS);
    expect(dueStage(at(1 * DAY + 1000), NOW)).toBe(ExpiryReminderStage.SEVEN_DAYS);
  });
  it('is ONE_DAY within the last day', () => {
    expect(dueStage(at(1 * DAY), NOW)).toBe(ExpiryReminderStage.ONE_DAY);
    expect(dueStage(at(60 * 1000), NOW)).toBe(ExpiryReminderStage.ONE_DAY);
  });
  it('is null once expired', () => {
    expect(dueStage(at(0), NOW)).toBeNull();
    expect(dueStage(at(-1000), NOW)).toBeNull();
  });
});

describe('EnrollmentExpiryRemindersService', () => {
  let prisma: any;
  let notifications: any;
  let lock: any;
  let service: EnrollmentExpiryRemindersService;

  const enrollment = (id: string, expiresIn: number) => ({
    id,
    studentId: `s-${id}`,
    courseId: 'c1',
    expiresAt: at(expiresIn),
    course: { title: 'Baking' },
  });

  beforeEach(() => {
    prisma = {
      enrollment: { findMany: jest.fn().mockResolvedValue([]) },
      enrollmentExpiryReminder: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn().mockResolvedValue({}),
      },
      notificationPreference: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    notifications = { notifyUser: jest.fn().mockResolvedValue({ id: 'n1' }) };
    lock = { withLock: jest.fn(async (_n: string, _t: number, fn: () => any) => fn()) };
    service = new EnrollmentExpiryRemindersService(prisma, notifications, lock);
  });

  it('queries only ACTIVE enrollments with a known future expiry inside 7 days', async () => {
    await service.sendDueReminders(NOW);
    const where = prisma.enrollment.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('ACTIVE');
    expect(where.expiresAt.gt).toEqual(NOW);
    expect(where.expiresAt.lte).toEqual(at(7 * DAY));
  });

  it('sends the 7-day reminder and marks it SENT only after acceptance', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 6 * DAY)]);
    const r = await service.sendDueReminders(NOW);
    expect(r.sent).toBe(1);
    expect(notifications.notifyUser).toHaveBeenCalledWith(
      's-e1',
      NotificationType.ENROLLMENT_EXPIRY_REMINDER,
      expect.stringContaining('7 days'),
      expect.any(String),
      expect.objectContaining({ stage: ExpiryReminderStage.SEVEN_DAYS }),
    );
    expect(prisma.enrollmentExpiryReminder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ExpiryReminderStatus.SENT }),
      }),
    );
  });

  it('sends the 1-day reminder inside the last day', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 20 * 60 * 60 * 1000)]);
    await service.sendDueReminders(NOW);
    expect(notifications.notifyUser.mock.calls[0][5 - 1].stage).toBe(ExpiryReminderStage.ONE_DAY);
    expect(notifications.notifyUser.mock.calls[0][2]).toContain('1 day');
  });

  it('sends nothing outside the windows (too early, expired, unknown expiry)', async () => {
    prisma.enrollment.findMany.mockResolvedValue([
      enrollment('far', 9 * DAY),
      enrollment('expired', -1000),
      { ...enrollment('unknown', 0), expiresAt: null },
    ]);
    const r = await service.sendDueReminders(NOW);
    expect(r.sent).toBe(0);
    expect(prisma.enrollmentExpiryReminder.createMany).not.toHaveBeenCalled();
    expect(notifications.notifyUser).not.toHaveBeenCalled();
  });

  it('does not resend when the reminder was already claimed/sent', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 2 * DAY)]);
    prisma.enrollmentExpiryReminder.createMany.mockResolvedValue({ count: 0 });
    prisma.enrollmentExpiryReminder.updateMany.mockResolvedValue({ count: 0 });
    const r = await service.sendDueReminders(NOW);
    expect(r.alreadyHandled).toBe(1);
    expect(notifications.notifyUser).not.toHaveBeenCalled();
  });

  it('concurrent runs: only the claim winner sends', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 2 * DAY)]);
    let taken = false;
    prisma.enrollmentExpiryReminder.createMany.mockImplementation(async () => {
      const count = taken ? 0 : 1;
      taken = true;
      return { count };
    });
    const [a, b] = await Promise.all([
      service.sendDueReminders(NOW),
      service.sendDueReminders(NOW),
    ]);
    expect(a.sent + b.sent).toBe(1);
    expect(notifications.notifyUser).toHaveBeenCalledTimes(1);
  });

  it('reclaims FAILED or lease-expired rows below the attempt cap only', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 2 * DAY)]);
    prisma.enrollmentExpiryReminder.createMany.mockResolvedValue({ count: 0 });
    prisma.enrollmentExpiryReminder.updateMany.mockResolvedValue({ count: 1 });
    const r = await service.sendDueReminders(NOW);
    expect(r.sent).toBe(1);
    const arg = prisma.enrollmentExpiryReminder.updateMany.mock.calls[0][0];
    expect(arg.where.attempts).toEqual({ lt: MAX_ATTEMPTS });
    expect(arg.where.OR).toEqual([
      { status: 'FAILED' },
      { status: 'PROCESSING', claimedAt: { lt: new Date(NOW.getTime() - CLAIM_LEASE_MS) } },
    ]);
    expect(arg.data.attempts).toEqual({ increment: 1 });
  });

  it('marks FAILED (not SENT) when the notification is not accepted, so it is retried', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 2 * DAY)]);
    notifications.notifyUser.mockResolvedValue(undefined);
    const r = await service.sendDueReminders(NOW);
    expect(r.failed).toBe(1);
    const statuses = prisma.enrollmentExpiryReminder.update.mock.calls.map(
      (c: any) => c[0].data.status,
    );
    expect(statuses).toEqual([ExpiryReminderStatus.FAILED]);
  });

  it('marks FAILED when notifyUser throws and keeps processing others', async () => {
    prisma.enrollment.findMany.mockResolvedValue([
      enrollment('e1', 2 * DAY),
      enrollment('e2', 2 * DAY),
    ]);
    notifications.notifyUser
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ id: 'n' });
    const r = await service.sendDueReminders(NOW);
    expect(r).toMatchObject({ failed: 1, sent: 1 });
  });

  it('respects disabled preferences (all channels off) without notifying', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 2 * DAY)]);
    prisma.notificationPreference.findUnique.mockResolvedValue({
      email: false,
      push: false,
      inApp: false,
    });
    const r = await service.sendDueReminders(NOW);
    expect(r.skipped).toBe(1);
    expect(notifications.notifyUser).not.toHaveBeenCalled();
    expect(prisma.enrollmentExpiryReminder.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: ExpiryReminderStatus.SKIPPED } }),
    );
  });

  it('delegates partial channel preferences to notifyUser', async () => {
    prisma.enrollment.findMany.mockResolvedValue([enrollment('e1', 2 * DAY)]);
    prisma.notificationPreference.findUnique.mockResolvedValue({
      email: false,
      push: false,
      inApp: true,
    });
    expect((await service.sendDueReminders(NOW)).sent).toBe(1);
  });

  it('cron runs under the distributed lock and skips when another instance holds it', async () => {
    lock.withLock.mockResolvedValueOnce(null);
    expect(await service.handleExpiryReminders()).toBeNull();
    expect(prisma.enrollment.findMany).not.toHaveBeenCalled();
    await service.handleExpiryReminders();
    expect(lock.withLock).toHaveBeenCalledWith(
      REMINDER_LOCK_NAME,
      expect.any(Number),
      expect.any(Function),
    );
    expect(prisma.enrollment.findMany).toHaveBeenCalled();
  });
});

describe('StellarService expiry parsing', () => {
  it('reads expiry ledger from event payload, never inventing one', () => {
    expect(StellarService.parseExpiryLedger({ expiry_ledger: 1500 })).toBe(1500);
    expect(StellarService.parseExpiryLedger({ expiryLedger: '1500' })).toBe(1500);
    expect(StellarService.parseExpiryLedger({ expiry_ledger: 1500n })).toBe(1500);
    expect(StellarService.parseExpiryLedger({})).toBeNull();
    expect(StellarService.parseExpiryLedger({ expiry_ledger: 0 })).toBeNull();
    expect(StellarService.parseExpiryLedger({ expiry_ledger: 'abc' })).toBeNull();
    expect(StellarService.parseExpiryLedger(null)).toBeNull();
  });
  it('estimates the timestamp from the tx ledger anchor', () => {
    const d = StellarService.estimateLedgerTime(1100, 1000, 1_700_000_000);
    expect(d!.getTime()).toBe((1_700_000_000 + 100 * 5) * 1000);
    expect(StellarService.estimateLedgerTime(null, 1000, 1_700_000_000)).toBeNull();
    expect(StellarService.estimateLedgerTime(1100, undefined, 1_700_000_000)).toBeNull();
  });
});
