import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ExecutionContext } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import { HealthController } from './health.controller';
import { ReadinessIndicators } from './readiness.indicators';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisRateLimitService } from '../../common/redis-rate-limit/redis-rate-limit.service';
import { EventsService } from '../events/events.service';
import { VirusScanService } from '../uploads/virus-scan.service';
import {
  RateLimitMiddleware,
  isHealthProbePath,
} from '../../common/middleware/rate-limit.middleware';
import { RoleThrottlerGuard } from '../../common/guards/role-throttler.guard';

const never = () => new Promise<never>(() => undefined);

describe('Health probes (#500)', () => {
  let prisma: { $queryRaw: jest.Mock };
  let redis: { ping: jest.Mock };
  let events: { getCheckpointStatus: jest.Mock };
  let virus: { getScannerStatus: jest.Mock };
  let stellar: { getLatestLedger: jest.Mock };
  let controller: HealthController;

  async function build(timeoutMs?: number) {
    const config = new ConfigService(timeoutMs ? { HEALTH_CHECK_TIMEOUT_MS: timeoutMs } : {});
    const mod = await Test.createTestingModule({
      imports: [TerminusModule],
      controllers: [HealthController],
      providers: [
        ReadinessIndicators,
        { provide: ConfigService, useValue: config },
        { provide: PrismaService, useValue: prisma },
        { provide: RedisRateLimitService, useValue: { redis } },
        { provide: EventsService, useValue: events },
        { provide: VirusScanService, useValue: virus },
      ],
    }).compile();
    controller = mod.get(HealthController);
  }

  const failure = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      return e.getResponse();
    }
    throw new Error('expected readiness to fail');
  };

  beforeEach(async () => {
    prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    redis = { ping: jest.fn().mockResolvedValue('PONG') };
    events = { getCheckpointStatus: jest.fn() };
    virus = { getScannerStatus: jest.fn() };
    stellar = { getLatestLedger: jest.fn() };
    await build(100);
  });

  describe('GET /health/live', () => {
    it('returns ok without touching any dependency', () => {
      const res = controller.live();
      expect(res.status).toBe('ok');
      expect(typeof res.uptimeSeconds).toBe('number');
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(redis.ping).not.toHaveBeenCalled();
      expect(events.getCheckpointStatus).not.toHaveBeenCalled();
      expect(virus.getScannerStatus).not.toHaveBeenCalled();
      expect(stellar.getLatestLedger).not.toHaveBeenCalled();
    });

    it('stays ok when the database and Redis are down or hanging', () => {
      prisma.$queryRaw.mockImplementation(never);
      redis.ping.mockRejectedValue(new Error('ECONNREFUSED'));
      expect(controller.live().status).toBe('ok');
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(redis.ping).not.toHaveBeenCalled();
    });

    it('is synchronous (cannot await anything) and never reads the Stellar service', () => {
      // The controller has no Stellar dependency at all.
      expect(Object.keys(controller as any).some((k) => /stellar/i.test(k))).toBe(false);
      expect(controller.live()).not.toBeInstanceOf(Promise);
    });
  });

  describe('GET /health/ready', () => {
    it('is ok when database and Redis are healthy', async () => {
      const res = await controller.ready();
      expect(res.status).toBe('ok');
      expect(res.info).toEqual({ database: { status: 'up' }, redis: { status: 'up' } });
    });

    it('fails with 503 when the database is unavailable', async () => {
      prisma.$queryRaw.mockRejectedValue(new Error('boom'));
      const body = await failure(controller.ready());
      expect(body.status).toBe('error');
      expect(body.error.database).toEqual({ status: 'down', reason: 'unavailable' });
      expect(body.info.redis).toEqual({ status: 'up' });
    });

    it('fails with 503 when Redis is unavailable', async () => {
      redis.ping.mockRejectedValue(new Error('ECONNREFUSED'));
      const body = await failure(controller.ready());
      expect(body.error.redis).toEqual({ status: 'down', reason: 'unavailable' });
      expect(body.info.database).toEqual({ status: 'up' });
    });

    it('fails when Redis answers something other than PONG', async () => {
      redis.ping.mockResolvedValue('LOADING');
      const body = await failure(controller.ready());
      expect(body.error.redis.status).toBe('down');
    });

    it('reports every failing dependency', async () => {
      prisma.$queryRaw.mockRejectedValue(new Error('x'));
      redis.ping.mockRejectedValue(new Error('y'));
      const body = await failure(controller.ready());
      expect(Object.keys(body.error).sort()).toEqual(['database', 'redis']);
    });

    it('times out a hanging database instead of blocking the probe', async () => {
      prisma.$queryRaw.mockImplementation(never);
      const started = Date.now();
      const body = await failure(controller.ready());
      expect(body.error.database).toEqual({ status: 'down', reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1500);
    });

    it('times out a hanging Redis', async () => {
      redis.ping.mockImplementation(never);
      const body = await failure(controller.ready());
      expect(body.error.redis).toEqual({ status: 'down', reason: 'timeout' });
    });

    it('does not expose connection strings, hosts or credentials from driver errors', async () => {
      prisma.$queryRaw.mockRejectedValue(
        new Error(
          "Can't reach database server at `db.internal:5432` postgresql://admin:s3cret@db.internal/prod",
        ),
      );
      redis.ping.mockRejectedValue(
        new Error('connect ECONNREFUSED redis://:hunter2@10.0.0.5:6379'),
      );
      const json = JSON.stringify(await failure(controller.ready()));
      for (const leak of [
        's3cret',
        'hunter2',
        'db.internal',
        '10.0.0.5',
        'postgresql://',
        'redis://',
        'ECONNREFUSED',
      ]) {
        expect(json).not.toContain(leak);
      }
    });

    it('does not call Stellar RPC, the virus scanner or the event poller', async () => {
      await controller.ready();
      expect(stellar.getLatestLedger).not.toHaveBeenCalled();
      expect(events.getCheckpointStatus).not.toHaveBeenCalled();
      expect(virus.getScannerStatus).not.toHaveBeenCalled();
    });

    it('falls back to the default timeout for an invalid HEALTH_CHECK_TIMEOUT_MS', async () => {
      const indicators = new ReadinessIndicators(
        prisma as any,
        { redis } as any,
        new ConfigService({ HEALTH_CHECK_TIMEOUT_MS: 'abc' }),
      );
      expect((indicators as any).timeoutMs).toBe(2000);
    });
  });
});

describe('Probe rate-limit exclusion (#500)', () => {
  class FakeRl {
    fixedWindow = jest.fn(async (_k: string, w: number) => ({ count: 1, ttlSeconds: w }));
  }
  const config = (values: Record<string, unknown> = {}) =>
    ({
      get: (k: string, f?: unknown) => (values[k] !== undefined ? values[k] : f),
    }) as unknown as ConfigService;

  describe('isHealthProbePath', () => {
    it('matches exactly the two probe routes', () => {
      expect(isHealthProbePath('/api/v1/health/live', '/api/v1')).toBe(true);
      expect(isHealthProbePath('/api/v1/health/ready', '/api/v1')).toBe(true);
      expect(isHealthProbePath('/api/v1/health/ready/', '/api/v1')).toBe(true);
      expect(isHealthProbePath('/api/v1/health/ready?x=1', '/api/v1')).toBe(true);
      expect(isHealthProbePath('/health/live', '')).toBe(true);
    });
    it('does not match look-alikes or other routes', () => {
      for (const p of [
        '/api/v1/health/live/extra',
        '/api/v1/health/liveness',
        '/api/v1/healthy/live',
        '/api/v1/courses',
        '/api/v1/auth/health/live',
        '/other/health/live',
      ]) {
        expect(isHealthProbePath(p, '/api/v1')).toBe(false);
      }
    });
  });

  describe('RateLimitMiddleware', () => {
    const run = async (path: string, cfg: Record<string, unknown> = {}) => {
      const rl = new FakeRl();
      const mw = new RateLimitMiddleware(config(cfg), rl as unknown as RedisRateLimitService);
      const next = jest.fn();
      const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
      await mw.use({ originalUrl: path, ip: '1.2.3.4' } as any, res as any, next);
      return { rl, next };
    };

    it.each(['/api/v1/health/live', '/api/v1/health/ready'])('does not count %s', async (path) => {
      const { rl, next } = await run(path);
      expect(rl.fixedWindow).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
    });

    it('honours a custom API prefix', async () => {
      const { rl } = await run('/v2/health/ready', { API_PREFIX: 'v2' });
      expect(rl.fixedWindow).not.toHaveBeenCalled();
    });

    it.each(['/api/v1/courses', '/api/v1/healthy', '/api/v1/auth/login', '/api/v1/healthcare/x'])(
      'still rate-limits %s',
      async (path) => {
        const { rl } = await run(path);
        expect(rl.fixedWindow).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe('RoleThrottlerGuard', () => {
    const ctx = (originalUrl: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ originalUrl, headers: {}, ip: '1.2.3.4' }),
          getResponse: () => ({
            setHeader: jest.fn(),
            status: jest.fn().mockReturnThis(),
            json: jest.fn(),
          }),
        }),
      }) as unknown as ExecutionContext;

    const build = (cfg: Record<string, unknown> = {}) => {
      const rl = new FakeRl();
      const guard = new RoleThrottlerGuard(
        config({ JWT_SECRET: 's', ROLE_THROTTLE_ANON_LIMIT: 2, ...cfg }),
        rl as unknown as RedisRateLimitService,
        { getUser: jest.fn(), assertActive: jest.fn() } as any,
      );
      return { guard, rl };
    };

    it.each(['/api/v1/health/live', '/api/v1/health/ready'])('never throttles %s', async (path) => {
      const { guard, rl } = build({ ROLE_THROTTLE_ANON_LIMIT: 0 });
      for (let i = 0; i < 50; i++) expect(await guard.canActivate(ctx(path))).toBe(true);
      expect(rl.fixedWindow).not.toHaveBeenCalled();
    });

    it('still throttles other routes, including look-alikes', async () => {
      const { guard, rl } = build();
      for (const path of [
        '/api/v1/courses',
        '/api/v1/health/live/x',
        '/api/v1/health/liveness',
        '/api/v1/health',
      ]) {
        await guard.canActivate(ctx(path));
      }
      expect(rl.fixedWindow).toHaveBeenCalledTimes(4);
    });

    it('actually returns 429 for a normal route over the limit', async () => {
      const rl = new FakeRl();
      rl.fixedWindow.mockResolvedValue({ count: 3, ttlSeconds: 30 });
      const guard = new RoleThrottlerGuard(
        config({ JWT_SECRET: 's', ROLE_THROTTLE_ANON_LIMIT: 2 }),
        rl as unknown as RedisRateLimitService,
        { getUser: jest.fn(), assertActive: jest.fn() } as any,
      );
      expect(await guard.canActivate(ctx('/api/v1/courses'))).toBe(false);
      expect(await guard.canActivate(ctx('/api/v1/health/ready'))).toBe(true);
    });
  });
});
