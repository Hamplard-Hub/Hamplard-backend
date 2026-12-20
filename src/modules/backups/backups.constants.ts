export const DB_BACKUP_S3_CLIENT = Symbol('DB_BACKUP_S3_CLIENT');

export const BACKUP_ENCRYPTION_ALGORITHM = 'aes-256-gcm';

export const BACKUP_ENCRYPTION_IV_LENGTH = 12;

export const BACKUP_ENCRYPTION_AUTH_TAG_LENGTH = 16;

export const BACKUP_ENCRYPTION_KEY_LENGTH = 32;

export const BACKUP_ENCRYPTION_METADATA_KEYS = {
  ALGORITHM: 'backup-encryption-algorithm',
  IV: 'backup-encryption-iv',
  AUTH_TAG: 'backup-encryption-auth-tag',
  ENCRYPTED: 'backup-encrypted',
} as const;

export const BACKUP_ENCRYPTION_MAGIC = Buffer.from('DBBACKUP1', 'ascii');