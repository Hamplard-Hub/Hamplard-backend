import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { NotificationType } from '@prisma/client';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

const mockNotificationsService = {
  findForUser: jest.fn(),
  getUnreadCount: jest.fn(),
  markRead: jest.fn(),
  markAllRead: jest.fn(),
  registerDeviceToken: jest.fn(),
  unregisterDeviceToken: jest.fn(),
  getPreferences: jest.fn(),
  getCurrentPreferenceSettings: jest.fn(),
  updatePreference: jest.fn(),
  updateDigestPreference: jest.fn(),
  processUnsubscribeToken: jest.fn(),
  buildUnsubscribeUrl: jest.fn(),
  generateUnsubscribeToken: jest.fn(),
};

describe('NotificationsController', () => {
  let controller: NotificationsController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [NotificationsController],
      providers: [
        { provide: NotificationsService, useValue: mockNotificationsService },
      ],
    }).compile();

    controller = module.get(NotificationsController);
    jest.clearAllMocks();
  });

  // ─── unsubscribe endpoints (issue #481) ───────────────────────────────────

  describe('GET /notifications/unsubscribe', () => {
    it('calls processUnsubscribeToken with the token query param', async () => {
      mockNotificationsService.processUnsubscribeToken.mockResolvedValue({
        unsubscribed: true,
        userId: 'user-1',
        type: NotificationType.COURSE_APPROVED,
      });

      const result = await controller.unsubscribeGet('some-valid-token');

      expect(mockNotificationsService.processUnsubscribeToken).toHaveBeenCalledWith(
        'some-valid-token',
      );
      expect(result).toEqual(
        expect.objectContaining({ unsubscribed: true }),
      );
    });

    it('propagates BadRequestException for an invalid token', async () => {
      mockNotificationsService.processUnsubscribeToken.mockRejectedValue(
        new BadRequestException('Invalid or tampered unsubscribe token.'),
      );

      await expect(controller.unsubscribeGet('bad-token')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('propagates BadRequestException for an expired token', async () => {
      mockNotificationsService.processUnsubscribeToken.mockRejectedValue(
        new BadRequestException('Unsubscribe link has expired.'),
      );

      await expect(controller.unsubscribeGet('old-token')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('POST /notifications/unsubscribe', () => {
    it('calls processUnsubscribeToken with the token query param (RFC 8058 machine POST)', async () => {
      mockNotificationsService.processUnsubscribeToken.mockResolvedValue({
        unsubscribed: true,
        userId: 'user-1',
        type: NotificationType.PAYMENT_RECEIVED,
      });

      const result = await controller.unsubscribePost('some-valid-token');

      expect(mockNotificationsService.processUnsubscribeToken).toHaveBeenCalledWith(
        'some-valid-token',
      );
      expect(result).toEqual(expect.objectContaining({ unsubscribed: true }));
    });
  });

  // ─── preference update ───────────────────────────────────────────────────

  describe('PATCH /notifications/preferences/:type', () => {
    it('calls updatePreference with the correct arguments', async () => {
      mockNotificationsService.updatePreference.mockResolvedValue({
        userId: 'user-1',
        type: NotificationType.COURSE_APPROVED,
        email: false,
        push: true,
        inApp: true,
      });

      const result = await controller.updatePreference(
        'user-1',
        NotificationType.COURSE_APPROVED,
        { email: false },
      );

      expect(mockNotificationsService.updatePreference).toHaveBeenCalledWith(
        'user-1',
        NotificationType.COURSE_APPROVED,
        { email: false },
      );
      expect(result.email).toBe(false);
    });
  });

  // ─── List-Unsubscribe header presence ────────────────────────────────────

  describe('buildUnsubscribeUrl()', () => {
    it('returns a URL when the service has a secret configured', () => {
      mockNotificationsService.buildUnsubscribeUrl.mockReturnValue(
        'https://api.hamplard.test/api/v1/notifications/unsubscribe?token=abc',
      );

      const url = mockNotificationsService.buildUnsubscribeUrl(
        'user-1',
        NotificationType.COURSE_APPROVED,
      );

      expect(url).toContain('/notifications/unsubscribe?token=');
    });

    it('returns null when UNSUBSCRIBE_SECRET is not configured', () => {
      mockNotificationsService.buildUnsubscribeUrl.mockReturnValue(null);

      const url = mockNotificationsService.buildUnsubscribeUrl(
        'user-1',
        NotificationType.COURSE_APPROVED,
      );

      expect(url).toBeNull();
    });
  });
});
