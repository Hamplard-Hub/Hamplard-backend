import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { S3Client } from "@aws-sdk/client-s3";
import { EnrollmentsModule } from "../enrollments/enrollments.module";
import { EnrollmentRestoreController } from "./enrollment-restore.controller";
import { EnrollmentRestoreService } from "./enrollment-restore.service";
import { RestoreController } from "./restore.controller";
import { RestoreService } from "./restore.service";
import { DB_BACKUP_S3_CLIENT } from "./backups.constants";
import { DbBackupService } from "./db-backup.service";

import { BackupsController } from "./backups.controller";
import { BackupsService } from "./backups.service";

@Module({
  imports: [ConfigModule, EnrollmentsModule],
  controllers: [
    EnrollmentRestoreController,
    RestoreController,
    BackupsController,
  ],
  providers: [
    EnrollmentRestoreService,
    RestoreService,
    BackupsService,
    {
      provide: DB_BACKUP_S3_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const endpoint = config.get<string>("BACKUP_S3_ENDPOINT");

        return new S3Client({
          region: config.get<string>("AWS_REGION", "us-east-1"),
          ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
        });
      },
    },
    DbBackupService,
  ],
  exports: [
    EnrollmentRestoreService,
    RestoreService,
    DbBackupService,
    BackupsService,
  ],
})
export class BackupsModule {}

/*
# Database Backup & Restore

This module uploads full `pg_dump` backups to S3 and provides restore endpoints.

## Encryption

Backups contain sensitive data (users, emails, phone numbers, KYC references, hashed
secrets) and are **always encrypted at rest** before leaving the application.

### Server-side encryption (SSE-KMS) — always enabled

Every `PutObject` request sets `ServerSideEncryption: "aws:kms"` with the key configured
via the `BACKUP_S3_KMS_KEY_ID` environment variable:

| Variable | Required | Description |
| --- | --- | --- |
| `BACKUP_S3_KMS_KEY_ID` | Yes (in production) | KMS key id, key ARN, or alias ARN used for SSE-KMS. |
| `BACKUP_S3_ENDPOINT` | No | Custom S3-compatible endpoint (e.g. MinIO). |
| `AWS_REGION` | No | AWS region, defaults to `us-east-1`. |

If `BACKUP_S3_KMS_KEY_ID` is not set, the upload falls back to the AWS-managed
`aws/s3` key (`SSE-KMS` with no explicit key id). Bucket-level default encryption is
**not** relied upon.

### Client-side encryption (optional)

For defence in depth, backups can additionally be encrypted in the application before
upload. Enable it with:

| Variable | Required | Description |
| --- | --- | --- |
| `BACKUP_CLIENT_SIDE_ENCRYPTION` | No | Set to `true` to encrypt the dump client-side before upload. |
| `BACKUP_CLIENT_SIDE_ENCRYPTION_KEY` | When enabled | Base64-encoded 32-byte AES-256 key. |

When enabled, the dump is encrypted with AES-256-GCM. The stored object has the
`.enc` suffix and the layout:

```
[12-byte IV][16-byte auth tag][ciphertext]
```

The key must be stored in a secrets manager and never committed to the repository.
Losing the key makes the backup unrecoverable.

## Restoring a backup

### 1. Download the object

```bash
aws s3 cp "s3://$BACKUP_S3_BUCKET/$BACKUP_KEY" ./backup.dump
```

### 2. Decrypt (only if client-side encryption was enabled)

```bash
# BACKUP_CLIENT_SIDE_ENCRYPTION_KEY is base64-encoded
node -e '
const fs = require("fs");
const crypto = require("crypto");
const key = Buffer.from(process.env.BACKUP_CLIENT_SIDE_ENCRYPTION_KEY, "base64");
const buf = fs.readFileSync("./backup.dump.enc");
const iv = buf.subarray(0, 12);
const tag = buf.subarray(12, 28);
const data = buf.subarray(28);
const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
decipher.setAuthTag(tag);
fs.writeFileSync("./backup.dump", Buffer.concat([decipher.update(data), decipher.final()]));
'
```

### 3. Restore with `pg_restore`

```bash
pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" ./backup.dump
```

## Required IAM permissions

The backup role needs the following permissions to upload and to restore:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:ListBucket"],
      "Resource": [
        "arn:aws:s3:::YOUR_BACKUP_BUCKET",
        "arn:aws:s3:::YOUR_BACKUP_BUCKET/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["kms:GenerateDataKey", "kms:Encrypt"],
      "Resource": "arn:aws:kms:REGION:ACCOUNT_ID:key/YOUR_KMS_KEY_ID"
    },
    {
      "Effect": "Allow",
      "Action": ["kms:Decrypt"],
      "Resource": "arn:aws:kms:REGION:ACCOUNT_ID:key/YOUR_KMS_KEY_ID"
    }
  ]
}
```

`kms:Decrypt` is required for anyone downloading a backup (the S3 service decrypts on
read using the caller's permissions). `kms:GenerateDataKey` is required for uploads.
If you use a KMS key alias, grant the permissions on the underlying key ARN.
*/