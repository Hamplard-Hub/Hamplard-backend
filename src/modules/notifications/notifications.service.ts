import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { GoogleAuth } from 'google-auth-library';
import * as nodemailer from 'nodemailer';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Notification, NotificationType, Prisma, UserRole } from '@prisma/client';
import { CursorPage, cursorPaginate } from '../../common/dto/cursor-pagination.dto';
import { QueueService } from '../../common/queue/queue.service';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import { UpdateNotificationPreferenceDto } from './dto/update-notification-preference.dto';
import { getBooleanConfig } from '../../common/config/env.util';
import { paginateByCursor, withCursorWhere } from '../../common/dto/cursor-pagination.dto';
import {
  generateUnsubscribeToken,
  verifyUnsubscribeToken,
} from './unsubscribe-token';

type ChannelState = { email: boolean; push: boolean; inApp: boolean };

const DEFAULT_CHANNEL_STATE: ChannelState = { email: true, push: true, inApp: true };
const NOTIFICATION_BATCH_SIZE = 500;
const ADMIN_BATCH_SIZE = 100;
const DIGEST_NOTIFICATION_BATCH_SIZE = 500;
import { ShutdownAwareCron } from '../../common/shutdown/shutdown-aware-cron';

@Injectable()
export class NotificationsService extends ShutdownAwareCron {
  private readonly logger = new Logger(NotificationsService.name);
  private transporter: nodemailer.Transporter;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly queueService: QueueService,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
  ) {
    const rawPort = this.config.get<string | number>('SMTP_PORT');
    const parsedPort = rawPort === undefined || rawPort === null || rawPort === '' ? 587 : Number(rawPort);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 587;
    if (rawPort !== undefined && rawPort !== null && rawPort !== '' && port !== parsedPort) {
      this.logger.warn(`Invalid SMTP_PORT "${rawPort}", falling back to 587`);
    }

    super();
    this.transporter = nodemailer.createTransport({
      host: this.config.get('SMTP_HOST'),
      port,
      secure: getBooleanConfig(this.config, 'SMTP_SECURE', false),
      requireTLS: getBooleanConfig(this.config, 'SMTP_REQUIRE_TLS', false),
      auth: {
        user: this.config.get('SMTP_USER'),
        pass: this.config.get('SMTP_PASS'),
      },
    });
  }

  async notifyUser(
    userId: string,
    type: NotificationType,
    title: string,
    message: string,
    data?: Record<string, any>,
  ) {
    try {
      // A missing preference row means "defaults" — nothing is inserted here, so
      // concurrent notifications for a new user cannot collide on (userId, type).
      const channelState = await this.getChannelState(userId, type);

      // The notification is always stored (audit trail); types with inApp disabled
      // are filtered out of the feed at read time.
      const notification = await this.prisma.notification.create({
        data: { userId, type, title, message, data: data ?? {} },
      });

      await this.ensureDigestPreference(userId);

      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      let emailJobId: string | undefined;
      if (user?.email && channelState.email) {
        try {
          const job = await this.queueService.enqueueNotificationEmail({
            userId,
            notificationId: notification.id,
            to: user.email,
            subject: title,
            text: message,
            type,
          });
          emailJobId = job.id;
          // Mark as emailed so the daily digest does not send it a second time.
          await this.prisma.notification.update({
            where: { id: notification.id },
            data: { emailSent: true },
          });
        } catch {
          this.logger.error(`Failed to enqueue email for user ${userId}`);
        }
      }

      if (channelState.push) {
        await this.sendPushNotification(userId, type, title, message, data);
      }

      return { ...notification, emailJobId };
    } catch {
      this.logger.error(`Failed to notify user ${userId}`);
    }
  }

  /**
   * Issue #338 — fans a notification out to every active ADMIN user so new
   * queue items (disputes, KYC, refunds, course reviews) are noticed promptly.
   *
   * Admins opt out per type through the regular preference endpoint
   * (`PATCH /notifications/preferences/:type`): an admin with email, push and
   * in-app all disabled for the type is skipped entirely. Partially disabled
   * channels are honoured by notifyUser as usual.
   *
   * Never throws — a notification failure must not fail the business action.
   */
  async notifyAdmins(
    type: NotificationType,
    title: string,
    message: string,
    data?: Record<string, any>,
  ) {
    try {
      const results: Awaited<ReturnType<NotificationsService['notifyUser']>>[] = [];
      let cursor: string | undefined;

      while (true) {
        const admins = await this.prisma.user.findMany({
          where: {
            role: UserRole.ADMIN,
            isBanned: false,
            deletedAt: null,
            deactivatedAt: null,
          },
          orderBy: { id: 'asc' },
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          take: ADMIN_BATCH_SIZE,
          select: { id: true },
        });
        if (admins.length === 0) {
          break;
        }

        const adminIds = admins.map((admin) => admin.id);
        const optedOut = await this.prisma.notificationPreference.findMany({
          where: {
            userId: { in: adminIds },
            type,
            email: false,
            push: false,
            inApp: false,
          },
          select: { userId: true },
          take: adminIds.length,
        });
        const optedOutIds = new Set(optedOut.map((pref) => pref.userId));
        const recipients = adminIds.filter((id) => !optedOutIds.has(id));

        results.push(
          ...(await Promise.all(
            recipients.map((adminId) => this.notifyUser(adminId, type, title, message, data)),
          )),
        );

        cursor = admins[admins.length - 1].id;
        if (admins.length < ADMIN_BATCH_SIZE) {
          break;
        }
      }

      return results.filter(Boolean);
    } catch (error) {
      this.logger.error(`Failed to notify admins (${type})`, error.message);
      return [];
    }
  }

  /**
   * Inbox page for a user, newest first. Uses keyset pagination over
   * (createdAt, id) (Issue #593) so deep pages stay as cheap as the first.
   */
  async findForUser(userId: string, unreadOnly = false, cursor?: string, limit = 20) {
    const where: any = { userId };
    if (unreadOnly) where.read = false;

    const hiddenTypes = await this.getInAppDisabledTypes(userId);
    if (hiddenTypes.length) where.type = { notIn: hiddenTypes };

    return paginateByCursor(
      { cursor, limit, sortField: 'createdAt' },
      (args) =>
        this.prisma.notification.findMany({
          ...args,
          where: withCursorWhere(where, args.where),
        }),
    );
  }

  /**
   * Cursor-paginated notification feed (issue #593): newest first, keyed on
   * `(createdAt, id)` so deep pages stay as cheap as the first one.
   */
  async findForUserCursor(
    userId: string,
    query: { unreadOnly?: boolean; cursor?: string; limit?: number },
  ): Promise<CursorPage<Notification>> {
    const where: Prisma.NotificationWhereInput = { userId };
    if (query.unreadOnly) where.read = false;

    const hiddenTypes = await this.getInAppDisabledTypes(userId);
    if (hiddenTypes.length) where.type = { notIn: hiddenTypes };

    return cursorPaginate(query, { sortField: 'createdAt' }, ({ where: keyset, orderBy, take }) =>
      this.prisma.notification.findMany({
        where: { AND: [where, keyset as Prisma.NotificationWhereInput] },
        orderBy: orderBy as Prisma.NotificationOrderByWithRelationInput[],
        take,
      }),
    );
  }

  async getUnreadCount(userId: string) {
    const hiddenTypes = await this.getInAppDisabledTypes(userId);
    const count = await this.prisma.notification.count({
      where: {
        userId,
        read: false,
        ...(hiddenTypes.length ? { type: { notIn: hiddenTypes } } : {}),
      },
    });
    return { count };
  }

  async processEmailJob(data: {
    notificationId: string;
    to: string;
    subject: string;
    text: string;
    type: NotificationType;
    userId?: string;
  }) {
    await this.sendEmail(data.to, data.subject, data.text, data.type, data.userId);
    await this.prisma.notification.update({
      where: { id: data.notificationId },
      data: { emailSent: true },
    });
  }

  async markRead(id: string, userId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id },
    });

    if (!notification) {
      throw new NotFoundException('Notification not found');
    }

    if (notification.userId !== userId) {
      throw new ForbiddenException('You do not have access to this notification');
    }

    let updatedNotification = notification;
    if (!notification.read) {
      updatedNotification = await this.prisma.notification.update({
        where: { id },
        data: { read: true },
      });
    }

    const unreadCount = await this.prisma.notification.count({
      where: { userId, read: false },
    });

    return {
      success: true,
      notification: updatedNotification,
      count: unreadCount,
    };
  }

  async markAllRead(userId: string) {
    const result = await this.prisma.notification.updateMany({
      where: { userId, read: false },
      data: { read: true },
    });

    const unreadCount = await this.prisma.notification.count({
      where: { userId, read: false },
    });

    return {
      success: true,
      markedCount: result.count,
      count: unreadCount,
    };
  }

  async registerDeviceToken(userId: string, token: string, platform = 'mobile') {
    this.assertValidToken(token);

    const normalized = token.trim();
    const existing = await this.prisma.notificationDeviceToken.findUnique({
      where: { token: normalized },
    });

    if (existing && existing.userId !== userId) {
      await this.prisma.notificationDeviceToken.update({
        where: { id: existing.id },
        data: { userId, isActive: true, platform },
      });
      return { registered: true, token: normalized, userId };
    }

    await this.prisma.notificationDeviceToken.upsert({
      where: { token: normalized },
      update: { userId, isActive: true, platform },
      create: { userId, token: normalized, platform, isActive: true },
    });

    return { registered: true, token: normalized, userId };
  }

  /**
   * Removes a device token owned by the user. Another user's token is reported
   * the same way as an unknown one, so callers cannot probe for tokens.
   */
  async unregisterDeviceToken(userId: string, token: string) {
    this.assertValidToken(token);

    const { count } = await this.prisma.notificationDeviceToken.deleteMany({
      where: { userId, token: token.trim() },
    });
    return { removed: count > 0 };
  }

  async listActiveTokens(userId: string) {
    const tokens: { token: string; platform: string | null }[] = [];
    let cursor: string | undefined;

    while (true) {
      const batch = await this.prisma.notificationDeviceToken.findMany({
        where: { userId, isActive: true },
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        take: NOTIFICATION_BATCH_SIZE,
        select: { id: true, token: true, platform: true },
      });
      if (batch.length === 0) {
        break;
      }

      tokens.push(...batch.map(({ token, platform }) => ({ token, platform })));
      cursor = batch[batch.length - 1].id;
      if (batch.length < NOTIFICATION_BATCH_SIZE) {
        break;
      }
    }
    return tokens;
  }

  /**
   * Returns the channel settings for every notification type. Types without a
   * stored row fall back to the defaults (all channels enabled) without writing.
   */
  async getPreferences(userId: string) {
    const prefs = await this.prisma.notificationPreference.findMany({
      where: { userId },
      take: Object.values(NotificationType).length,
      select: { type: true, email: true, push: true, inApp: true },
    });
    const stored = new Map(prefs.map((pref) => [pref.type, pref]));

    return Object.values(NotificationType)
      .sort()
      .reduce((acc, type) => {
        const pref = stored.get(type);
        acc[type] = pref
          ? { email: pref.email, push: pref.push, inApp: pref.inApp }
          : { ...DEFAULT_CHANNEL_STATE };
        return acc;
      }, {} as Record<string, ChannelState>);
  }

  async updatePreference(userId: string, type: NotificationType, preferences: UpdateNotificationPreferenceDto) {
    this.assertValidNotificationType(type);

    // True PATCH semantics: only the channels present in the body are changed.
    const changes: Partial<ChannelState> = {};
    if (preferences.email !== undefined) changes.email = preferences.email;
    if (preferences.push !== undefined) changes.push = preferences.push;
    if (preferences.inApp !== undefined) changes.inApp = preferences.inApp;

    const record = await this.prisma.notificationPreference.upsert({
      where: { userId_type: { userId, type } },
      update: changes,
      create: {
        userId,
        type,
        ...DEFAULT_CHANNEL_STATE,
        ...changes,
      },
    });

    return record;
  }

  async getCurrentPreferenceSettings(userId: string) {
    return this.getPreferences(userId);
  }

  async updateDigestPreference(userId: string, emailEnabled: boolean) {
    return this.prisma.notificationDigestPreference.upsert({
      where: { userId },
      update: { emailEnabled },
      create: { userId, emailEnabled },
    });
  }

  // ─── Unsubscribe (issue #481) ───────────────────────────────────────────

  /**
   * Generate a signed unsubscribe token scoped to a user and notification type.
   * The token is embedded in outgoing emails as an unsubscribe link.
   */
  generateUnsubscribeToken(userId: string, type: string): string {
    const secret = this.unsubscribeSecret();
    return generateUnsubscribeToken(userId, type, secret);
  }

  /**
   * Verify a signed unsubscribe token and disable the matching notification
   * channel for that user. Returns the updated preference record.
   *
   * Public endpoint — no authentication required.
   */
  async processUnsubscribeToken(token: string) {
    const secret = this.unsubscribeSecret();

    let payload: ReturnType<typeof verifyUnsubscribeToken>;
    try {
      payload = verifyUnsubscribeToken(token, secret);
    } catch (err: any) {
      if (err?.message === 'expired') {
        throw new BadRequestException('Unsubscribe link has expired. Please re-request from your account settings.');
      }
      throw new BadRequestException('Invalid or tampered unsubscribe token.');
    }

    const { userId, type } = payload;

    this.assertValidNotificationType(type as NotificationType);

    const record = await this.prisma.notificationPreference.upsert({
      where: { userId_type: { userId, type: type as NotificationType } },
      update: { email: false },
      create: {
        userId,
        type: type as NotificationType,
        ...DEFAULT_CHANNEL_STATE,
        email: false,
      },
    });

    return { unsubscribed: true, userId, type, record };
  }

  /**
   * Build the unsubscribe URL to embed in outgoing emails.
   * Falls back gracefully when UNSUBSCRIBE_SECRET is not configured (no link).
   */
  buildUnsubscribeUrl(userId: string, type: string): string | null {
    const secret = this.config.get<string>('UNSUBSCRIBE_SECRET');
    if (!secret) return null;

    const tok = generateUnsubscribeToken(userId, type, secret);
    const apiBase = this.apiBaseUrl();
    return `${apiBase}/notifications/unsubscribe?token=${encodeURIComponent(tok)}`;
  }

  private static readonly DIGEST_BATCH_SIZE = 100;

  @Cron('0 0 8 * * *')
  async sendDailyDigest() {
    await this.runCron('sendDailyDigest', async () => {
      const doDigest = async () => {
        return this.lockService.withLock('daily-digest', 1 * 60 * 60 * 1000, async () => {
          let cursor: string | undefined;

          while (true) {
            const batch = await this.prisma.notificationDigestPreference.findMany({
              where: { emailEnabled: true },
              include: { user: { select: { name: true, email: true } } },
              orderBy: { id: 'asc' },
              take: NotificationsService.DIGEST_BATCH_SIZE,
              ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
            });

            if (!batch.length) {
              break;
            }
            cursor = batch[batch.length - 1].id;

          for (const entry of batch) {
            const since = entry.lastDigestAt ?? new Date(Date.now() - 24 * 60 * 60 * 1000);

            // Types the user has disabled for email must not appear in the digest.
            const emailDisabledPrefs = await this.prisma.notificationPreference.findMany({
              where: { userId: entry.userId, email: false },
              select: { type: true },
              take: Object.values(NotificationType).length,
            });
            const emailDisabledTypes = emailDisabledPrefs.map((pref) => pref.type);

            const unreadNotifications = await this.prisma.notification.findMany({
              where: {
                userId: entry.userId,
                read: false,
                emailSent: false,
                createdAt: { gte: since },
                ...(emailDisabledTypes.length ? { type: { notIn: emailDisabledTypes } } : {}),
              },
              orderBy: { createdAt: 'desc' },
              take: DIGEST_NOTIFICATION_BATCH_SIZE + 1,
            });

            if (!unreadNotifications.length) {
              continue;
            }

            const hasMoreNotifications =
              unreadNotifications.length > DIGEST_NOTIFICATION_BATCH_SIZE;
            const notificationsToSend = unreadNotifications.slice(
              0,
              DIGEST_NOTIFICATION_BATCH_SIZE,
            );
            const html = this.renderDigestTemplate(
              entry.user.name ?? entry.user.email ?? 'there',
              notificationsToSend,
            );
            const recipient = entry.user.email;
            if (!recipient) {
              this.logger.warn(`Skipping digest for ${entry.userId}: no email address`);
              continue;
            }

            try {
              await this.transporter.sendMail({
                from: this.config.get('EMAIL_FROM', 'noreply@hamplard.com'),
                to: recipient,
                subject: 'Your daily Hamplard digest',
                text: `You have ${notificationsToSend.length} unread updates.`,
                html,
                ...this.buildListUnsubscribeHeaders(entry.userId, 'DIGEST', recipient),
              });
              await this.prisma.notification.updateMany({
                where: { id: { in: notificationsToSend.map((n) => n.id) } },
                data: { emailSent: true },
              });
              if (!hasMoreNotifications) {
                await this.prisma.notificationDigestPreference.update({
                  where: { id: entry.id },
                  data: { lastDigestAt: new Date() },
                });
              }
              this.logger.log(`Digest email sent for user ${entry.userId}`);
            } catch {
              this.logger.error(`Digest email failed for user ${entry.userId}`);
            }
          }

          if (batch.length < NotificationsService.DIGEST_BATCH_SIZE) {
            break;
          }
          }
        });
      };

      if (this.cronMonitor) {
        return this.cronMonitor.run('notification-daily-digest', doDigest);
      }
      return doDigest();
      });
  }

  /** Emails a generated invoice PDF to the student. */
  async sendInvoiceEmail(
    to: string,
    invoiceNumber: number,
    courseTitle: string,
    pdfBuffer: Buffer,
  ): Promise<boolean> {
    const platformName = this.config.get('PLATFORM_NAME', 'Hamplard');
    const safePlatformName = this.escapeHtml(platformName);
    const safeCourseTitle = this.escapeHtml(courseTitle);
    try {
      await this.transporter.sendMail({
        from: this.config.get('EMAIL_FROM', 'noreply@hamplard.com'),
        to,
        subject: `🧾 ${platformName} — Invoice #${invoiceNumber}`,
        text: `Thank you for your purchase of "${courseTitle}". Your invoice #${invoiceNumber} is attached.`,
        html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px;">
            <h2 style="color:#059669;">${safePlatformName}</h2>
            <p style="color:#444;line-height:1.6;">
              Thank you for your purchase of "${safeCourseTitle}". Your invoice #${invoiceNumber} is attached.
            </p>
          </div>
        `,
        attachments: [
          {
            filename: `invoice-${invoiceNumber}.pdf`,
            content: pdfBuffer,
            contentType: 'application/pdf',
          },
        ],
      });
      return true;
    } catch {
      this.logger.error(`Invoice email failed for invoice ${invoiceNumber}`);
      return false;
    }
  }

  private async sendPushNotification(
    userId: string,
    type: NotificationType,
    title: string,
    message: string,
    data?: Record<string, any>,
  ) {
    const payload = this.buildPushPayload(type, title, message, data);
    const tokens = await this.listActiveTokens(userId);

    if (!tokens.length) {
      this.logger.debug(`No active push tokens for user ${userId}`);
      return;
    }

    let accessToken: string;
    let projectId: string;
    try {
      ({ accessToken, projectId } = await this.getFcmAccessToken());
    } catch (error) {
      this.logger.warn(`Push delivery skipped for ${userId}: ${(error as Error).message}`);
      return;
    }

    const fcmUrl = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;

    for (const tokenEntry of tokens) {
      try {
        const response = await fetch(fcmUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token: tokenEntry.token,
              notification: payload.notification,
              data: payload.data,
            },
          }),
        });

        if (!response.ok) {
          const errorBody = await response.text().catch(() => '');
          if (this.isInvalidFcmTokenResponse(response.status, errorBody)) {
            await this.deactivateToken(tokenEntry.token);
            this.logger.warn(`Deactivated invalid FCM token for ${userId} via ${tokenEntry.platform ?? 'mobile'}`);
          } else {
            throw new Error(`FCM returned ${response.status}: ${errorBody.slice(0, 200)}`);
          }
          continue;
        }

        this.logger.log(`Push delivered for ${userId} via ${tokenEntry.platform ?? 'mobile'}`);
      } catch (error) {
        this.logger.error(`Push delivery failed for ${userId}`, (error as Error).message);
      }
    }
  }

  private async getFcmAccessToken(): Promise<{ accessToken: string; projectId: string }> {
    const projectId = this.config.get<string>('FIREBASE_PROJECT_ID');
    const clientEmail = this.config.get<string>('FIREBASE_CLIENT_EMAIL');
    const privateKey = this.config.get<string>('FIREBASE_PRIVATE_KEY')?.replace(/\\n/g, '\n');

    if (!projectId || !clientEmail || !privateKey) {
      throw new Error(
        'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY are not configured',
      );
    }

    const auth = new GoogleAuth({
      credentials: { client_email: clientEmail, private_key: privateKey },
      scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
    });
    const client = await auth.getClient();
    const token = await client.getAccessToken();
    const accessToken = typeof token === 'string' ? token : token?.token;
    if (!accessToken) {
      throw new Error('Failed to obtain FCM access token');
    }
    return { accessToken, projectId };
  }

  private isInvalidFcmTokenResponse(status: number, body: string): boolean {
    if (status === 404 || status === 400) {
      return /UNREGISTERED|INVALID_ARGUMENT|Requested entity was not found|not a valid FCM/i.test(body);
    }
    return false;
  }

  private async deactivateToken(token: string) {
    await this.prisma.notificationDeviceToken.updateMany({
      where: { token },
      data: { isActive: false },
    });
  }

  private buildPushPayload(type: NotificationType, title: string, message: string, data?: Record<string, any>) {
    const baseData: Record<string, string> = {};
    for (const [key, value] of Object.entries(data ?? {})) {
      baseData[key] = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    }

    return {
      notification: {
        title,
        body: message,
      },
      data: {
        type,
        ...baseData,
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
      },
    };
  }

  private assertValidToken(token: string) {
    if (!token || !/^[A-Za-z0-9:_-]{10,}$/.test(token.trim())) {
      throw new BadRequestException('Device token must be a non-empty Firebase-like token');
    }
  }

  private assertValidNotificationType(type: NotificationType) {
    if (!Object.values(NotificationType).includes(type as NotificationType)) {
      throw new BadRequestException('Invalid notification type identifier');
    }
  }

  /** Single-query lookup of one type's channels; a missing row means defaults. */
  private async getChannelState(userId: string, type: NotificationType): Promise<ChannelState> {
    const pref = await this.prisma.notificationPreference.findUnique({
      where: { userId_type: { userId, type } },
    });
    return pref
      ? { email: pref.email, push: pref.push, inApp: pref.inApp }
      : { ...DEFAULT_CHANNEL_STATE };
  }

  private async getInAppDisabledTypes(userId: string): Promise<NotificationType[]> {
    const disabled = await this.prisma.notificationPreference.findMany({
      where: { userId, inApp: false },
      select: { type: true },
      take: Object.values(NotificationType).length,
    });
    return disabled.map((pref) => pref.type);
  }

  /**
   * Opts the user into the daily digest by default. `skipDuplicates` turns the
   * insert into ON CONFLICT DO NOTHING, so concurrent calls never throw.
   */
  private async ensureDigestPreference(userId: string) {
    await this.prisma.notificationDigestPreference.createMany({
      data: [{ userId, emailEnabled: true }],
      skipDuplicates: true,
    });
  }

  private renderDigestTemplate(userName: string, notifications: Array<{ title: string; message: string }>) {
    const safeUserName = this.escapeHtml(userName);
    const items = notifications
      .map((item) => `<li style="margin-bottom:8px;"><strong>${this.escapeHtml(item.title)}</strong><div>${this.escapeHtml(item.message)}</div></li>`)
      .join('');

    return `
      <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px;">
        <h2 style="color:#059669;">Hi ${safeUserName}</h2>
        <p>You have ${notifications.length} unread updates waiting for you.</p>
        <ul>${items}</ul>
      </div>
    `;
  }

  private escapeHtml(value: string) {
    return (value ?? '').replace(/[&<>"']/g, (character) => {
      const entities: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      };
      return entities[character];
    });
  }

  private async sendEmail(
    to: string,
    subject: string,
    text: string,
    type: NotificationType,
    userId?: string,
  ) {
    const platformName = this.config.get('PLATFORM_NAME', 'Hamplard');
    const emoji: Partial<Record<NotificationType, string>> = {
      COURSE_APPROVED: '✅',
      COURSE_REJECTED: '📝',
      ENROLLMENT_CONFIRMED: '🎓',
      COURSE_COMPLETED: '🏆',
      CERTIFICATE_ISSUED: '🎓',
      CERTIFICATE_REVOKED: '❌',
      ASSIGNMENT_APPROVED: '✅',
      ASSIGNMENT_REJECTED: '🔄',
      ASSIGNMENT_SUBMITTED: '📋',
      PAYMENT_RECEIVED: '💰',
      NEW_ENROLLMENT: '👋',
      DISPUTE_FILED: '⚠️',
      KYC_SUBMITTED: '🪪',
      REFUND_REQUESTED: '↩️',
      COURSE_SUBMITTED_FOR_REVIEW: '🔍',
      DISPUTE_RESOLVED: '✅',
      KYC_APPROVED: '🪪',
      KYC_REJECTED: '❌',
      PAYOUT_PROCESSED: '💸',
      PAYOUT_SCHEDULED: '📅',
      REVIEW_REPLY: '💬',
      NEW_DEVICE_LOGIN: '🔐',
    };

    const unsubscribeUrl = userId ? this.buildUnsubscribeUrl(userId, type) : null;
    const unsubscribeFooter = unsubscribeUrl
      ? `<p style="margin-top:16px;"><a href="${this.escapeHtml(unsubscribeUrl)}" style="color:#999;font-size:12px;">Unsubscribe from these emails</a></p>`
      : '';
    const unsubscribeTextFooter = unsubscribeUrl
      ? `\n\nTo stop receiving these emails: ${unsubscribeUrl}`
      : '';

    await this.transporter.sendMail({
        from: this.config.get('EMAIL_FROM', 'noreply@hamplard.com'),
        to,
        subject: `${emoji[type] ?? '📬'} ${platformName} — ${subject}`,
        text: text + unsubscribeTextFooter,
        html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px;">
            <h2 style="color:#059669;">${this.escapeHtml(platformName)}</h2>
            <p style="color:#444;line-height:1.6;">${this.escapeHtml(text)}</p>
            <hr style="border:none;border-top:1px solid #eee;margin:24px 0;" />
            <small style="color:#999;">
              You're receiving this because you have an account on ${this.escapeHtml(platformName)}.
            </small>
            ${unsubscribeFooter}
          </div>
        `,
        ...this.buildListUnsubscribeHeaders(userId ?? null, type, to),
    });
  }

  /**
   * Build RFC 2369-compliant `List-Unsubscribe` and `List-Unsubscribe-Post`
   * headers for outgoing emails. When UNSUBSCRIBE_SECRET is not configured,
   * returns an empty object so the headers are simply omitted.
   */
  private buildListUnsubscribeHeaders(
    userId: string | null,
    type: string,
    recipientEmail: string,
  ): Record<string, string> {
    if (!userId) return {};
    const url = this.buildUnsubscribeUrl(userId, type);
    if (!url) return {};

    // RFC 2369 mailto: fallback for clients that do not support HTTPS
    const mailtoUnsub = `mailto:${this.config.get('EMAIL_FROM', 'noreply@hamplard.com')}?subject=unsubscribe&body=${encodeURIComponent(`${userId} ${type} ${recipientEmail}`)}`;

    return {
      'List-Unsubscribe': `<${url}>, <${mailtoUnsub}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
  }

  private unsubscribeSecret(): string {
    const secret = this.config.get<string>('UNSUBSCRIBE_SECRET');
    if (!secret) {
      throw new BadRequestException(
        'Unsubscribe functionality is not configured. Set the UNSUBSCRIBE_SECRET environment variable.',
      );
    }
    return secret;
  }

  private apiBaseUrl(): string {
    const configured = this.config.get<string>('PUBLIC_API_URL');
    if (configured) return configured.replace(/\/$/, '');

    const appBaseUrl = this.config
      .get<string>('APP_BASE_URL', 'http://localhost:3000')
      .replace(/\/$/, '');
    const apiPrefix = this.config
      .get<string>('API_PREFIX', 'api/v1')
      .replace(/^\/+|\/+$/g, '');
    return `${appBaseUrl}/${apiPrefix}`;
  }
}
