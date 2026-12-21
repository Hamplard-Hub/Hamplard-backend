import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthCheckError, HealthIndicatorResult } from '@nestjs/terminus';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisRateLimitService } from '../../common/redis-rate-limit/redis-rate-limit.service';

export const DEFAULT_READINESS_TIMEOUT_MS = 2000;

/**
 * Dependency checks for GET /health/ready (issue #500).
 *
 * Each check is bounded by a timeout so a hung dependency can never hold the
 * probe open, and reports only `up`/`down` plus a coarse reason
 * (`timeout` | `unavailable`). Raw driver errors — which can contain hosts,
 * ports or database names — are logged server-side and never returned.
 */
@Injectable()
export class ReadinessIndicators {
  private readonly logger = new Logger(ReadinessIndicators.name);
  private readonly timeoutMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisRateLimitService,
    config: ConfigService,
  ) {
    const configured = Number(config.get('HEALTH_CHECK_TIMEOUT_MS', DEFAULT_READINESS_TIMEOUT_MS));
    this.timeoutMs =
      Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_READINESS_TIMEOUT_MS;
  }

  database(): Promise<HealthIndicatorResult> {
    return this.probe('database', () => this.prisma.$queryRaw`SELECT 1`);
  }

  redisCheck(): Promise<HealthIndicatorResult> {
    return this.probe('redis', async () => {
      const reply = await this.redis.redis.ping();
      if (reply !== 'PONG') throw new Error(`unexpected PING reply`);
    });
  }

  private async probe(key: string, fn: () => Promise<unknown>): Promise<HealthIndicatorResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError()), this.timeoutMs);
    });
    try {
      // The losing promise is left to settle on its own; swallow its rejection.
      const work = fn();
      work.catch(() => undefined);
      await Promise.race([work, timeout]);
      return { [key]: { status: 'up' } };
    } catch (error: any) {
      const reason = error instanceof TimeoutError ? 'timeout' : 'unavailable';
      this.logger.warn(`Readiness check "${key}" failed (${reason}): ${error?.message}`);
      throw new HealthCheckError(`${key} check failed`, { [key]: { status: 'down', reason } });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

class TimeoutError extends Error {
  constructor() {
    super('timed out');
  }
}
