// sessions.service.ts — issue #69: session and device management
import { Injectable, NotFoundException, ForbiddenException, Logger } from '@nestjs/common';
// issue #416: session revocation linked to refresh-token family
import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { silentError } from '../../common/utils/silent-error';
import { NotificationsService } from '../notifications/notifications.service';

export interface DeviceMetadata {
  userAgent?: string;
  ipAddress?: string;
}

/** Very small heuristic parser — good enough for a human-readable device label. */
function parseDeviceLabel(userAgent?: string): string | undefined {
  if (!userAgent) return undefined;

  let browser = 'Unknown browser';
  if (/edg\//i.test(userAgent)) browser = 'Edge';
  else if (/chrome\//i.test(userAgent) && !/chromium/i.test(userAgent)) browser = 'Chrome';
  else if (/firefox\//i.test(userAgent)) browser = 'Firefox';
  else if (/safari\//i.test(userAgent) && !/chrome\//i.test(userAgent)) browser = 'Safari';
  else if (/opr\//i.test(userAgent)) browser = 'Opera';

  let os = 'Unknown OS';
  if (/windows/i.test(userAgent)) os = 'Windows';
  else if (/iphone|ipad|ios/i.test(userAgent)) os = 'iOS';
  else if (/android/i.test(userAgent)) os = 'Android';
  else if (/mac os/i.test(userAgent)) os = 'macOS';
  else if (/linux/i.test(userAgent)) os = 'Linux';

  return `${browser} on ${os}`;
}

/** Most active sessions listed per user (issue #592), most recently used first. */
const MAX_LISTED_SESSIONS = 100;

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async createSession(params: {
    userId: string;
    jti: string;
    refreshFamilyId?: string;
    expiresAt: Date;
    meta?: DeviceMetadata;
    familyId?: string;
  }) {
    const { userId, jti, refreshFamilyId, expiresAt, meta, familyId } = params;
    const deviceLabel = parseDeviceLabel(meta?.userAgent);
    const ipAddress = meta?.ipAddress;

    const isNewDevice = await this.isNewDeviceLogin(
      userId,
      deviceLabel,
      ipAddress,
      familyId,
      refreshFamilyId,
    );

    const session = await this.prisma.session.create({
      data: {
        userId,
        jti,
        familyId,
        refreshFamilyId,
        expiresAt,
        userAgent: meta?.userAgent,
        ipAddress,
        deviceLabel,
      },
    });

    if (isNewDevice && this.notifications) {
      await this.notifyNewDeviceLogin(userId, session);
    }

    return session;
  }

  private async isNewDeviceLogin(
    userId: string,
    deviceLabel?: string,
    ipAddress?: string,
    familyId?: string,
    refreshFamilyId?: string,
  ): Promise<boolean> {
    if (!this.notifications) return false;
    if (!deviceLabel && !ipAddress) return false;

    try {
      // Token rotation on an existing session family is not a new login,
      // even if the client's IP changes mid-session.
      const familyMatches = [
        ...(familyId ? [{ familyId }] : []),
        ...(refreshFamilyId ? [{ refreshFamilyId }] : []),
      ];
      if (familyMatches.length > 0) {
        const sameFamily = await this.prisma.session.findFirst({
          where: { userId, OR: familyMatches },
          select: { id: true },
        });
        if (sameFamily) return false;
      }

      const knownDevice = await this.prisma.session.findFirst({
        where: {
          userId,
          deviceLabel: deviceLabel ?? null,
          ipAddress: ipAddress ?? null,
        },
        select: { id: true },
      });
      if (knownDevice) return false;

      // Only alert when the user already has at least one prior session;
      // the very first login establishes their baseline device.
      const anyPriorSession = await this.prisma.session.findFirst({
        where: { userId },
        select: { id: true },
      });
      return Boolean(anyPriorSession);
    } catch (error) {
      this.logger.warn(
        `Failed to check whether login is from a new device for user ${userId}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  private async notifyNewDeviceLogin(
    userId: string,
    session: {
      id: string;
      deviceLabel: string | null;
      ipAddress: string | null;
      userAgent: string | null;
      createdAt?: Date;
    },
  ): Promise<void> {
    if (!this.notifications) return;

    const device = session.deviceLabel ?? 'Unknown device';
    const ip = session.ipAddress ?? 'unknown IP';
    const sessionsUrl = this.getSessionsPageUrl();
    const title = 'New login from an unrecognized device';
    const message =
      `We detected a new sign-in to your account from ${device} (IP: ${ip}). ` +
      `If this wasn't you, review and revoke your active sessions here: ${sessionsUrl}`;

    try {
      await this.notifications.notifyUser(
        userId,
        NotificationType.NEW_DEVICE_LOGIN,
        title,
        message,
        {
          sessionId: session.id,
          deviceLabel: session.deviceLabel,
          ipAddress: session.ipAddress,
          userAgent: session.userAgent,
          sessionsUrl,
          loggedInAt: (session.createdAt ?? new Date()).toISOString(),
        },
      );
    } catch (error) {
      this.logger.error(
        `Failed to send new device login notification for user ${userId}`,
        (error as Error).message,
      );
    }
  }

  private getSessionsPageUrl(): string {
    const frontendUrl = (
      this.config?.get<string>('FRONTEND_URL', 'http://localhost:3001') ??
      'http://localhost:3001'
    ).replace(/\/$/, '');
    return `${frontendUrl}/settings/sessions`;
  }

  /** Used by JwtAuthGuard to reject requests carrying a revoked/expired session token. */
  async isSessionActive(jti: string): Promise<boolean> {
    const session = await this.prisma.session.findUnique({ where: { jti } });
    if (!session) return false;
    if (session.revokedAt) return false;
    if (session.expiresAt <= new Date()) return false;
    return true;
  }

  async touchLastActive(jti: string): Promise<void> {
    await this.prisma.session
      .updateMany({ where: { jti, revokedAt: null }, data: { lastActiveAt: new Date() } })
      .catch(silentError(this.logger, 'Session touch', jti));
  }

  async listSessions(userId: string, currentJti?: string) {
    const sessions = await this.prisma.session.findMany({
      where: { userId, revokedAt: null },
      orderBy: { lastActiveAt: 'desc' },
      take: MAX_LISTED_SESSIONS,
    });

    return sessions.map((s) => ({
      id: s.id,
      deviceLabel: s.deviceLabel,
      userAgent: s.userAgent,
      ipAddress: s.ipAddress,
      createdAt: s.createdAt,
      lastActiveAt: s.lastActiveAt,
      expiresAt: s.expiresAt,
      isCurrent: Boolean(currentJti) && s.jti === currentJti,
    }));
  }

  async revokeSession(userId: string, sessionId: string) {
    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('Session not found');
    if (session.userId !== userId) {
      throw new ForbiddenException('You do not own this session');
    }
    if (session.revokedAt) {
      return { id: session.id, revoked: true, revokedAt: session.revokedAt };
    }

    const now = new Date();
    const updated = await this.prisma.session.update({
      where: { id: sessionId },
      data: { revokedAt: now },
    });

    // Revoke the linked refresh-token family so stolen refresh tokens cannot continue refreshing (issue #416)
    if (session.familyId) {
      await this.prisma.refreshToken.updateMany({
        where: { familyId: session.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
    }

    return { id: updated.id, revoked: true, revokedAt: updated.revokedAt };
  }

  async revokeAllExceptCurrent(userId: string, currentJti?: string) {
    const where: { userId: string; revokedAt: null; jti?: { not: string } } = { userId, revokedAt: null };
    if (currentJti) where.jti = { not: currentJti };

    // Find sessions to revoke along with their familyIds. Must see every
    // matching session (not a page) so each refresh family is revoked; scoped
    // to one user's active sessions and selects two columns.
    // eslint-disable-next-line no-restricted-syntax -- bounded: one user's active sessions, all must be revoked
    const sessionsToRevoke = await this.prisma.session.findMany({
      where,
      select: { id: true, familyId: true },
    });

    const now = new Date();
    const result = await this.prisma.session.updateMany({
      where,
      data: { revokedAt: now },
    });

    const familyIds = sessionsToRevoke
      .map((s) => s.familyId)
      .filter((fid): fid is string => Boolean(fid));

    let currentFamilyId: string | null = null;
    if (currentJti) {
      const currentSession = await this.prisma.session.findUnique({
        where: { jti: currentJti },
        select: { familyId: true },
      });
      currentFamilyId = currentSession?.familyId ?? null;
    }

    const targetFamilyIds = currentFamilyId
      ? familyIds.filter((fid) => fid !== currentFamilyId)
      : familyIds;

    if (targetFamilyIds.length > 0) {
      await this.prisma.refreshToken.updateMany({
        where: { familyId: { in: targetFamilyIds }, revokedAt: null },
        data: { revokedAt: now },
      });
    }

    return { revoked: true, revokedCount: result.count };
  }

  async logoutCurrentSession(userId: string, jti?: string) {
    if (!jti) {
      return { revoked: true, revokedCount: 0 };
    }

    const session = await this.prisma.session.findUnique({ where: { jti } });
    if (!session || session.userId !== userId) {
      return { revoked: true, revokedCount: 0 };
    }

    const revokedAt = new Date();
    const sessionUpdate = this.prisma.session.updateMany({
      where: {
        userId,
        ...(session.refreshFamilyId
          ? { refreshFamilyId: session.refreshFamilyId }
          : { jti }),
        revokedAt: null,
      },
      data: { revokedAt },
    });

    if (session.refreshFamilyId) {
      const [sessionResult] = await this.prisma.$transaction([
        sessionUpdate,
        this.prisma.refreshToken.updateMany({
          where: { familyId: session.refreshFamilyId, revokedAt: null },
          data: { revokedAt },
        }),
      ]);
      return { revoked: true, revokedCount: sessionResult.count };
    }

    const sessionResult = await sessionUpdate;
    return { revoked: true, revokedCount: sessionResult.count };
  }

  async logoutAll(userId: string) {
    const revokedAt = new Date();
    const [sessions, refreshTokens] = await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt },
      }),
    ]);

    return {
      revoked: true,
      revokedSessionCount: sessions.count,
      revokedRefreshTokenCount: refreshTokens.count,
    };
  }
}
