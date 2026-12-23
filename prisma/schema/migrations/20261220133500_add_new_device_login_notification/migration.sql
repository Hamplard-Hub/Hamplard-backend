-- Add notification type for logins from a new device/IP combination.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'NEW_DEVICE_LOGIN';
