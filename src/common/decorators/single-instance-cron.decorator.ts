import { Cron, CronExpression } from '@nestjs/schedule';
import { DistributedLockService } from '../scheduling/distributed-lock.service';

/**
 * Issue #580: @SingleInstanceCron() decorator for distributed cron jobs.
 *
 * Wraps @Cron to ensure the job runs on only one instance across
 * multiple API servers, using Redis-backed distributed locks.
 *
 * Usage:
 *   @SingleInstanceCron('0 2 * * *', 'audit-log-cleanup', 3600000)
 *   async cleanupAuditLogs() {
 *     // Job runs on only one instance
 *   }
 *
 * Parameters:
 *   - expression: NestJS CronExpression (e.g., '0 2 * * *' for 2 AM daily)
 *   - lockName: Unique lock identifier (e.g., 'audit-log-cleanup')
 *   - ttlMs: Lock time-to-live in milliseconds (should exceed expected job duration)
 */
export function SingleInstanceCron(
  expression: string | CronExpression,
  lockName: string,
  ttlMs: number,
) {
  return function (
    target: any,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
  ) {
    const originalMethod = descriptor.value;

    // Wrap the method to acquire lock before execution
    descriptor.value = async function (...args: any[]) {
      const lockService = this.lockService as DistributedLockService;
      if (!lockService) {
        throw new Error(
          `${target.constructor.name} must inject DistributedLockService as 'lockService' to use @SingleInstanceCron`,
        );
      }

      return lockService.withLock(lockName, ttlMs, () =>
        originalMethod.apply(this, args),
      );
    };

    // Apply the standard @Cron decorator
    return Cron(expression)(target, propertyKey, descriptor);
  };
}
