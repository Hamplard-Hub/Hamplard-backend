import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiOkResponse, ApiQuery } from '@nestjs/swagger';
import { NotificationType } from '@prisma/client';
import { NotificationsService } from './notifications.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { QueryNotificationsDto } from './dto/query-notifications.dto';
import { ApiCursorPaginatedResponse } from '../../common/dto/cursor-pagination.dto';
import { ApiCursorPaginatedResponse, isCursorRequest } from '../../common/dto/cursor-pagination.dto';
import { UpdateNotificationPreferenceDto } from './dto/update-notification-preference.dto';

@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  @ApiOperation({ summary: 'Get notifications for the authenticated user (cursor-paginated)' })
  @ApiCursorPaginatedResponse()
  findAll(@CurrentUser('id') userId: string, @Query() query: QueryNotificationsDto) {
    return this.notificationsService.findForUser(userId, query.unreadOnly, query.cursor, query.limit);
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Get unread notification count for the authenticated user' })
  getUnreadCount(@CurrentUser('id') userId: string) {
    return this.notificationsService.getUnreadCount(userId);
  }

  @Get('unread/count')
  @ApiOperation({
    summary: 'Get unread notification count for the authenticated user (deprecated alias)',
    description: 'Use GET /notifications/unread-count instead. This alias will be removed in the next release.',
    deprecated: true,
  })
  getUnreadCountAlias(@CurrentUser('id') userId: string) {
    return this.notificationsService.getUnreadCount(userId);
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark a notification as read' })
  markRead(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.notificationsService.markRead(id, userId);
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  markAllRead(@CurrentUser('id') userId: string) {
    return this.notificationsService.markAllRead(userId);
  }

  @Post('devices/register')
  @ApiOperation({ summary: 'Register a mobile device token for push notifications' })
  registerDeviceToken(
    @CurrentUser('id') userId: string,
    @Body('token') token: string,
    @Body('platform') platform?: string,
  ) {
    return this.notificationsService.registerDeviceToken(userId, token, platform);
  }

  @Delete('devices/:token')
  @ApiOperation({
    summary: 'Stop push notifications to one of the current user’s devices',
    description: 'Safe to repeat. removed is false when the token is not registered to the caller.',
  })
  unregisterDeviceToken(@CurrentUser('id') userId: string, @Param('token') token: string) {
    return this.notificationsService.unregisterDeviceToken(userId, token);
  }

  @Get('preferences')
  @ApiOperation({ summary: 'Get the current notification channel preferences' })
  getPreferences(@CurrentUser('id') userId: string) {
    return this.notificationsService.getCurrentPreferenceSettings(userId);
  }

  @Patch('preferences/:type')
  @ApiOperation({ summary: 'Update notification preferences for a specific notification type' })
  updatePreference(
    @CurrentUser('id') userId: string,
    @Param('type') type: NotificationType,
    @Body() preferences: UpdateNotificationPreferenceDto,
  ) {
    return this.notificationsService.updatePreference(userId, type, preferences);
  }

  @Patch('digest-preference')
  @ApiOperation({ summary: 'Enable or disable the daily digest email' })
  updateDigestPreference(@CurrentUser('id') userId: string, @Body('emailEnabled') emailEnabled: boolean) {
    return this.notificationsService.updateDigestPreference(userId, emailEnabled);
  }

  /**
   * Public endpoint — no authentication required.
   *
   * Verifies a signed unsubscribe token and disables the email channel for
   * the notification type encoded in the token. Returns 400 for invalid or
   * expired tokens so callers can distinguish between the two failure modes.
   *
   * Supports both GET (clicked from an email client) and POST (RFC 8058
   * one-click unsubscribe, used by mail clients that send a machine POST).
   */
  @Get('unsubscribe')
  @ApiOperation({
    summary: 'One-click email unsubscribe (GET — clicked from email client)',
    description:
      'Verifies the signed token from the email link and disables the email ' +
      'channel for that notification type. No authentication required. ' +
      'Returns 400 for invalid or expired tokens.',
  })
  @ApiQuery({ name: 'token', required: true, description: 'Signed unsubscribe token from the email link' })
  @ApiOkResponse({ description: 'Successfully unsubscribed.' })
  unsubscribeGet(@Query('token') token: string) {
    return this.notificationsService.processUnsubscribeToken(token);
  }

  @Post('unsubscribe')
  @ApiOperation({
    summary: 'One-click email unsubscribe (POST — RFC 8058 machine-driven)',
    description:
      'Verifies the signed token and disables the email channel. ' +
      'Used by mail clients that issue a POST for List-Unsubscribe=One-Click. ' +
      'No authentication required.',
  })
  @ApiQuery({ name: 'token', required: true, description: 'Signed unsubscribe token' })
  @ApiOkResponse({ description: 'Successfully unsubscribed.' })
  unsubscribePost(@Query('token') token: string) {
    return this.notificationsService.processUnsubscribeToken(token);
  }
}
