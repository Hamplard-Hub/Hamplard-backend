import { execFile } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { DB_BACKUP_S3_CLIENT } from './backups.constants';
import { getBooleanConfig } from '../../common/config/env.util';
import { ShutdownAwareCron } from '../../common/shutdown/shutdown-aware-cron';

export type BackupRunState = 'SUCCESS' | 'FAILED' | 'SKIPPED';

export type BackupEncryptionMode = 'SSE-KMS' | 'SSE-KMS+CLIENT-SIDE';

export interface BackupEncryptionMetadata {
  mode: BackupEncryptionMode;
  serverSideEncryption: 'aws:kms';
  kmsKeyId?: string;
  clientSideAlgorithm?: 'aes-256-gcm';
  clientSideIv?: string;
  clientSideAuthTag?: string;
  clientSideKeyId?: string;
  clientSideKeyVersion?: string;
  clientSideSalt?: string;
}

export interface BackupRunStatus {
  state: BackupRunState;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  dumpDurationMs?: number;
  sizeBytes?: number;
  objectKey?: string;
  encryptionMode?: BackupEncryptionMode;
  message?: string;
}

interface DatabaseConnection {
  hostname: string;
  port: string;
  username: string;
  password: string;
  database: string;
  sslMode?: string;
}

@Injectable()
export class DbBackupService extends ShutdownAwareCron {
  private readonly logger = new Logger(DbBackupService.name);
  private backupInProgress = false;
  private lastRunStatus: BackupRunStatus | null = null;

  constructor(
    private readonly config: ConfigService,
    @Inject(DB_BACKUP_S3_CLIENT) private readonly s3Client: S3Client,
    private readonly lockService: DistributedLockService,
    @Optional() private readonly cronMonitor?: CronMonitorService,
  ) {
    super();
  }

  @Cron('0 0 2 * * *', {
    name: 'nightly-database-backup',
    timeZone: 'UTC',
  })
  async handleScheduledBackup(): Promise<BackupRunStatus> {
    await this.runCron('handleScheduledBackup', async () => {
      return this.lockService.withLock('nightly-database-backup', 2 * 60 * 60 * 1000, async () => {
        if (this.cronMonitor) {
          return this.cronMonitor.run('nightly-database-backup', () => this.runBackup());
        }
        return this.runBackup();
      });
      });
  }

  async runBackup(): Promise<BackupRunStatus> {
    const startedAt = new Date();

    if (!this.isBackupEnabled()) {
      return this.recordSkippedRun(startedAt, 'Database backups are disabled');
    }

    if (this.backupInProgress) {
      return this.recordSkippedRun(
        startedAt,
        'A database backup is already in progress',
      );
    }

    this.backupInProgress = true;
    let temporaryDirectory: string | undefined;
    let dumpDurationMs: number | undefined;
    let sizeBytes: number | undefined;
    let objectKey: string | undefined;
    let encryptionMode: BackupEncryptionMode | undefined;

    this.logger.log(`Database backup started at ${startedAt.toISOString()}`);

    try {
      const databaseUrl = this.getRequiredConfig('DATABASE_URL');
      const bucket = this.getRequiredConfig('BACKUP_S3_BUCKET');
      const prefix = this.getObjectPrefix();
      const connection = this.parseDatabaseUrl(databaseUrl);

      temporaryDirectory = await mkdtemp(join(tmpdir(), 'hamplard-db-backup-'));
      const fileName = `hamplard-${this.toFileTimestamp(startedAt)}.dump`;
      const dumpPath = join(temporaryDirectory, fileName);
      objectKey = `${prefix}/${fileName}`;

      const dumpStartedAt = Date.now();
      await this.createDump(connection, dumpPath);
      dumpDurationMs = Date.now() - dumpStartedAt;
      if (this.isShuttingDown) {
        return this.recordSkippedRun(startedAt, 'Shutdown requested before backup upload');
      }

      const dumpStats = await stat(dumpPath);
      if (!dumpStats.isFile() || dumpStats.size === 0) {
        throw new Error('pg_dump created an empty backup archive');
      }

      await this.validateDump(dumpPath);

      const kmsKeyId = this.getKmsKeyId();
      const clientSideEncryptionEnabled = this.isClientSideEncryptionEnabled();

      let uploadPath = dumpPath;
      let uploadKey = objectKey;
      let encryptionMetadata: BackupEncryptionMetadata = {
        mode: 'SSE-KMS',
        serverSideEncryption: 'aws:kms',
        ...(kmsKeyId ? { kmsKeyId } : {}),
      };

      if (clientSideEncryptionEnabled) {
        const encryptedPath = `${dumpPath}.enc`;
        const clientSideMetadata = await this.encryptDumpFile(
          dumpPath,
          encryptedPath,
        );
        uploadPath = encryptedPath;
        uploadKey = `${objectKey}.enc`;
        encryptionMetadata = {
          ...encryptionMetadata,
          mode: 'SSE-KMS+CLIENT-SIDE',
          ...clientSideMetadata,
        };
      }

      objectKey = uploadKey;
      encryptionMode = encryptionMetadata.mode;

      const uploadStats = await stat(uploadPath);
      if (!uploadStats.isFile() || uploadStats.size === 0) {
        throw new Error('Backup archive to upload is empty');
      }
      sizeBytes = uploadStats.size;

      const checksum = await this.calculateChecksum(uploadPath);

      const metadata: Record<string, string> = {
        'dump-duration-ms': String(dumpDurationMs),
        'encryption-mode': encryptionMetadata.mode,
        'server-side-encryption': encryptionMetadata.serverSideEncryption,
        ...(encryptionMetadata.kmsKeyId
          ? { 'kms-key-id': encryptionMetadata.kmsKeyId }
          : {}),
        ...(encryptionMetadata.clientSideAlgorithm
          ? { 'client-side-algorithm': encryptionMetadata.clientSideAlgorithm }
          : {}),
        ...(encryptionMetadata.clientSideIv
          ? { 'client-side-iv': encryptionMetadata.clientSideIv }
          : {}),
        ...(encryptionMetadata.clientSideAuthTag
          ? { 'client-side-auth-tag': encryptionMetadata.clientSideAuthTag }
          : {}),
        ...(encryptionMetadata.clientSideKeyId
          ? { 'client-side-key-id': encryptionMetadata.clientSideKeyId }
          : {}),
        ...(encryptionMetadata.clientSideKeyVersion
          ? { 'client-side-key-version': encryptionMetadata.clientSideKeyVersion }
          : {}),
        ...(encryptionMetadata.clientSideSalt
          ? { 'client-side-salt': encryptionMetadata.clientSideSalt }
          : {}),
      };

      await this.s3Client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: uploadKey,
          Body: createReadStream(uploadPath),
          ContentLength: sizeBytes,
          ContentType: 'application/octet-stream',
          ChecksumSHA256: checksum,
          ServerSideEncryption: 'aws:kms',
          ...(kmsKeyId ? { SSEKMSKeyId: kmsKeyId } : {}),
          Metadata: metadata,
        }),
      );

      if (clientSideEncryptionEnabled) {
        const sidecarKey = `${uploadKey}.meta.json`;
        const sidecarBody = Buffer.from(
          JSON.stringify(
            {
              objectKey: uploadKey,
              createdAt: startedAt.toISOString(),
              encryption: encryptionMetadata,
              checksumSha256: checksum,
              sizeBytes,
            },
            null,
            2,
          ),
          'utf8',
        );
        await this.s3Client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: sidecarKey,
            Body: sidecarBody,
            ContentLength: sidecarBody.length,
            ContentType: 'application/json',
            ChecksumSHA256: createHash('sha256')
              .update(sidecarBody)
              .digest('base64'),
            ServerSideEncryption: 'aws:kms',
            ...(kmsKeyId ? { SSEKMSKeyId: kmsKeyId } : {}),
          }),
        );
      }

      await this.rotateExpiredBackups(bucket, prefix);

      const status = this.createStatus(startedAt, 'SUCCESS', {
        dumpDurationMs,
        sizeBytes,
        objectKey,
        encryptionMode,
      });
      this.lastRunStatus = status;
      this.logger.log(`Database backup succeeded ${JSON.stringify(status)}`);
      return status;
    } catch (error) {
      const message = this.getErrorMessage(error);
      const status = this.createStatus(startedAt, 'FAILED', {
        dumpDurationMs,
        sizeBytes,
        objectKey,
        encryptionMode,
        message,
      });
      this.lastRunStatus = status;
      this.logger.error(`Database backup failed ${JSON.stringify(status)}`);
      return status;
    } finally {
      if (temporaryDirectory) {
        await rm(temporaryDirectory, { recursive: true, force: true }).catch(
          (error) =>
            this.logger.warn(
              `Failed to remove temporary backup files: ${this.getErrorMessage(error)}`,
            ),
        );
      }
      this.backupInProgress = false;
    }
  }

  getLastRunStatus(): BackupRunStatus | null {
    return this.lastRunStatus ? { ...this.lastRunStatus } : null;
  }

  private async createDump(
    connection: DatabaseConnection,
    dumpPath: string,
  ): Promise<void> {
    await this.runDatabaseCommand(
      'pg_dump',
      ['--format=custom', '--no-password', '--file', dumpPath],
      connection,
    );
  }

  private async validateDump(dumpPath: string): Promise<void> {
    await this.runDatabaseCommand('pg_restore', ['--list', dumpPath]);
  }

  private runDatabaseCommand(
    command: string,
    args: string[],
    connection?: DatabaseConnection,
  ): Promise<void> {
    const commandEnvironment = connection
      ? {
          ...process.env,
          PGHOST: connection.hostname,
          PGPORT: connection.port,
          PGUSER: connection.username,
          PGPASSWORD: connection.password,
          PGDATABASE: connection.database,
          ...(connection.sslMode ? { PGSSLMODE: connection.sslMode } : {}),
        }
      : process.env;

    return new Promise((resolve, reject) => {
      execFile(
        command,
        args,
        {
          env: commandEnvironment,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, _stdout, stderr) => {
          if (!error) {
            resolve();
            return;
          }

          const detail = stderr.trim() || error.message;
          reject(new Error(`${command} failed: ${detail}`));
        },
      );
    });
  }

  private async calculateChecksum(dumpPath: string): Promise<string> {
    const hash = createHash('sha256');

    for await (const chunk of createReadStream(dumpPath)) {
      hash.update(chunk);
    }

    return hash.digest('base64');
  }

  /**
   * Encrypts the dump file with AES-256-GCM using a key derived from
   * BACKUP_CLIENT_SIDE_KEY. The output file layout is:
   *   [16-byte salt][12-byte IV][ciphertext][16-byte auth tag]
   * The salt, IV and auth tag are also returned so they can be stored in S3
   * object metadata and a sidecar `.meta.json` file.
   *
   * Restore procedure:
   *   1. Download the `.enc` object (and its `.enc.meta.json` sidecar).
   *   2. Derive the key: scryptSync(BACKUP_CLIENT_SIDE_KEY, salt, 32).
   *   3. Decrypt with createDecipheriv('aes-256-gcm', key, iv) and
   *      decipher.setAuthTag(authTag).
   *   4. Run `pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" <file>`.
   */
  private async encryptDumpFile(
    sourcePath: string,
    destinationPath: string,
  ): Promise<BackupEncryptionMetadata> {
    const passphrase = this.getRequiredConfig('BACKUP_CLIENT_SIDE_KEY');
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(passphrase, salt, 32);
    const cipher = createCipheriv('aes-256-gcm', key, iv);

    const output = createWriteStream(destinationPath);
    output.write(salt);
    output.write(iv);

    await pipeline(createReadStream(sourcePath), cipher, output);
    const authTag = cipher.getAuthTag();
    await writeFile(destinationPath, authTag, { flag: 'a' });

    return {
      mode: 'SSE-KMS+CLIENT-SIDE',
      serverSideEncryption: 'aws:kms',
      clientSideAlgorithm: 'aes-256-gcm',
      clientSideIv: iv.toString('base64'),
      clientSideAuthTag: authTag.toString('base64'),
      clientSideSalt: salt.toString('base64'),
      clientSideKeyId: this.config.get<string>('BACKUP_CLIENT_SIDE_KEY_ID')?.trim() || undefined,
      clientSideKeyVersion:
        this.config.get<string>('BACKUP_CLIENT_SIDE_KEY_VERSION')?.trim() ||
        undefined,
    };
  }

  /**
   * Decrypts a client-side encrypted backup archive. Exposed for restore
   * tooling/tests; the restore procedure is documented on encryptDumpFile.
   */
  async decryptBackupFile(
    encryptedPath: string,
    destinationPath: string,
    metadata: BackupEncryptionMetadata,
  ): Promise<void> {
    if (metadata.clientSideAlgorithm !== 'aes-256-gcm') {
      throw new Error('Unsupported client-side encryption algorithm');
    }
    if (
      !metadata.clientSideIv ||
      !metadata.clientSideAuthTag ||
      !metadata.clientSideSalt
    ) {
      throw new Error('Missing client-side encryption metadata');
    }

    const passphrase = this.getRequiredConfig('BACKUP_CLIENT_SIDE_KEY');
    const salt = Buffer.from(metadata.clientSideSalt, 'base64');
    const iv = Buffer.from(metadata.clientSideIv, 'base64');
    const authTag = Buffer.from(metadata.clientSideAuthTag, 'base64');
    const key = scryptSync(passphrase, salt, 32);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const encrypted = await import('node:fs/promises').then((fs) =>
      fs.readFile(encryptedPath),
    );
    const headerLength = 16 + 12;
    const ciphertext = encrypted.subarray(headerLength, encrypted.length - 16);

    await pipeline(
      [ciphertext],
      decipher,
      createWriteStream(destinationPath),
    );
  }

  private getKmsKeyId(): string | undefined {
    const kmsKeyId = this.config.get<string>('BACKUP_S3_KMS_KEY_ID')?.trim();
    if (kmsKeyId) {
      return kmsKeyId;
    }

    const allowBucketDefault = getBooleanConfig(
      this.config,
      'BACKUP_S3_ALLOW_BUCKET_DEFAULT_ENCRYPTION',
      false,
    );
    if (allowBucketDefault) {
      this.logger.warn(
        'BACKUP_S3_KMS_KEY_ID is not set; relying on the S3 bucket default KMS key for backup encryption',
      );
      return undefined;
    }

    throw new Error(
      'BACKUP_S3_KMS_KEY_ID is required when database backups are enabled (set BACKUP_S3_ALLOW_BUCKET_DEFAULT_ENCRYPTION=true to explicitly allow the bucket default key)',
    );
  }

  private isClientSideEncryptionEnabled(): boolean {
    return getBooleanConfig(this.config, 'BACKUP_CLIENT_SIDE_ENCRYPTION', false);
  }

  private async rotateExpiredBackups(
    bucket: string,
    prefix: string,
  ): Promise<void> {
    const retentionDays = this.getPositiveInteger('BACKUP_RETENTION_DAYS', 30);
    const expiresBefore = new Date(
      Date.now() - retentionDays * 24 * 60 * 60 * 1000,
    );
    let continuationToken: string | undefined;
    let deletedCount = 0;

    do {
      const response = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: `${prefix}/`,
          ContinuationToken: continuationToken,
        }),
      );
      const expiredObjects = (response.Contents ?? [])
        .filter(
          (object) =>
            object.Key &&
            object.LastModified &&
            object.LastModified < expiresBefore,
        )
        .map((object) => ({ Key: object.Key as string }));

      if (expiredObjects.length > 0) {
        const deleteResponse = await this.s3Client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: expiredObjects,
              Quiet: true,
            },
          }),
        );
        if (deleteResponse.Errors?.length) {
          throw new Error(
            `Failed to delete ${deleteResponse.Errors.length} expired backup object(s)`,
          );
        }
        deletedCount += expiredObjects.length;
      }

      continuationToken = response.IsTruncated
        ? response.NextContinuationToken
        : undefined;
    } while (continuationToken && !this.isShuttingDown);

    if (this.isShuttingDown && continuationToken) {
      this.logger.warn('Backup retention stopped because shutdown is in progress');
    } else {
      this.logger.log(
        `Database backup retention completed: deleted ${deletedCount} object(s) older than ${retentionDays} day(s)`,
      );
    }
  }

  private parseDatabaseUrl(databaseUrl: string): DatabaseConnection {
    let parsedUrl: URL;

    try {
      parsedUrl = new URL(databaseUrl);
    } catch {
      throw new Error('DATABASE_URL must be a valid PostgreSQL URL');
    }

    if (
      parsedUrl.protocol !== 'postgresql:' &&
      parsedUrl.protocol !== 'postgres:'
    ) {
      throw new Error('DATABASE_URL must use the PostgreSQL protocol');
    }

    const database = decodeURIComponent(parsedUrl.pathname.replace(/^\//, ''));
    if (!parsedUrl.hostname || !database) {
      throw new Error('DATABASE_URL must include a host and database name');
    }

    return {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || '5432',
      username: decodeURIComponent(parsedUrl.username),
      password: decodeURIComponent(parsedUrl.password),
      database,
      sslMode: parsedUrl.searchParams.get('sslmode') ?? undefined,
    };
  }

  private getRequiredConfig(key: string): string {
    const value = this.config.get<string>(key)?.trim();
    if (!value) {
      throw new Error(`${key} is required when database backups are enabled`);
    }
    return value;
  }

  private getObjectPrefix(): string {
    const configuredPrefix = this.config.get<string>(
      'BACKUP_S3_PREFIX',
      'database-backups',
    );
    const prefix = configuredPrefix.replace(/^\/+|\/+$/g, '');
    return prefix || 'database-backups';
  }

  private getPositiveInteger(key: string, fallback: number): number {
    const configuredValue = this.config.get<string | number>(key, fallback);
    const parsedValue = Number(configuredValue);

    if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
      throw new Error(`${key} must be a positive integer`);
    }

    return parsedValue;
  }

  private isBackupEnabled(): boolean {
    return getBooleanConfig(this.config, 'BACKUP_ENABLED', false);
  }

  private recordSkippedRun(startedAt: Date, message: string): BackupRunStatus {
    const status = this.createStatus(startedAt, 'SKIPPED', { message });
    this.lastRunStatus = status;
    this.logger.warn(`Database backup skipped ${JSON.stringify(status)}`);
    return status;
  }

  private createStatus(
    startedAt: Date,
    state: BackupRunState,
    details: Partial<BackupRunStatus>,
  ): BackupRunStatus {
    const completedAt = new Date();
    return {
      state,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: completedAt.getTime() - startedAt.getTime(),
      ...details,
    };
  }

  private toFileTimestamp(date: Date): string {
    return date.toISOString().replace(/[:.]/g, '-');
  }

  private getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown error';
  }
}

/**
 * Database backup encryption & restore notes
 * ------------------------------------------
 * Uploads always use SSE-KMS (`ServerSideEncryption: 'aws:kms'`). Configure
 * `BACKUP_S3_KMS_KEY_ID` with the KMS key id/ARN/alias used to encrypt the
 * backup objects. If the bucket has a default KMS key and you explicitly
 * accept relying on it, set `BACKUP_S3_ALLOW_BUCKET_DEFAULT_ENCRYPTION=true`.
 *
 * Optional client-side encryption: set `BACKUP_CLIENT_SIDE_ENCRYPTION=true`
 * and provide `BACKUP_CLIENT_SIDE_KEY` (passphrase used to derive an AES-256
 * key via scrypt). Optionally set `BACKUP_CLIENT_SIDE_KEY_ID` and
 * `BACKUP_CLIENT_SIDE_KEY_VERSION` for key rotation bookkeeping. Encrypted
 * objects are stored with a `.enc` suffix, and a `.enc.meta.json` sidecar
 * records the algorithm, salt, IV, auth tag, key id/version and checksum.
 *
 * Restore procedure:
 *   1. Download the backup object (and the `.meta.json` sidecar if present).
 *   2. If the object ends with `.enc`, decrypt it with `decryptBackupFile`
 *      (or manually: derive key = scryptSync(BACKUP_CLIENT_SIDE_KEY, salt, 32),
 *      then AES-256-GCM decrypt using the stored IV and auth tag).
 *   3. Verify the SHA-256 checksum matches the stored value.
 *   4. Restore with:
 *        pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" <file>
 *   5. Ensure the IAM principal performing the restore has `kms:Decrypt`
 *      permission on the configured KMS key.
 */
