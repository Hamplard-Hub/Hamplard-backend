import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthCheckError,
  HealthIndicatorResult,
  PrismaHealthIndicator,
} from '@nestjs/terminus';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EventsService } from '../events/events.service';
import { VirusScanService } from '../uploads/virus-scan.service';
import { StellarService } from '../../common/stellar/stellar.service';
import { ReadinessIndicators } from './readiness.indicators';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly prismaHealth: PrismaHealthIndicator,
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly virusScan: VirusScanService,
    private readonly stellar: StellarService,
    private readonly readiness: ReadinessIndicators,
  ) {}

  @Get()
  @HealthCheck()
  @ApiOperation({ summary: 'Check API and database health' })
  check() {
    return this.health.check([
      () => this.prismaHealth.pingCheck('database', this.prisma),
      () => this.eventPollerCheckpointIndicator(),
      () => this.virusScannerIndicator(),
      () => this.stellarRpcIndicator(),
    ]);
  }

  /**
   * Liveness probe: "is the process up and able to answer HTTP?".
   * Deliberately touches nothing else — no database, Redis, Stellar RPC or any
   * other network call — so a slow or broken dependency can never make the
   * orchestrator restart a healthy process. Rate-limit exempt (see
   * isHealthProbePath).
   */
  @Get('live')
  @ApiOperation({ summary: 'Liveness probe (process only, no dependency checks)' })
  live() {
    return { status: 'ok', uptimeSeconds: Math.floor(process.uptime()) };
  }

  /**
   * Readiness probe: "can this instance serve traffic right now?".
   * Checks the dependencies every request path needs — PostgreSQL and Redis —
   * each with a timeout. Returns 503 when one is down, so the load balancer
   * stops routing here without restarting the process. Stellar RPC is
   * intentionally not part of readiness: only enrollment verification needs it
   * synchronously, and failing readiness on an RPC outage would take every
   * unrelated endpoint out of rotation (see /health/checkpoint for the poller).
   */
  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: 'Readiness probe (database and Redis, with timeouts); 503 when a critical dependency is down',
  })
  ready() {
    return this.health.check([
      () => this.readiness.database(),
      () => this.readiness.redisCheck(),
    ]);
  }

  @Get('checkpoint')
  @ApiOperation({
    summary: 'Current Stellar event-poller ledger checkpoint (crash recovery)',
  })
  checkpoint() {
    return this.events.getCheckpointStatus();
  }

  /**
   * Reports the event-poller checkpoint inside the aggregate health check.
   * Informational only: it always reports `up` (with a `checkpointHealthy`
   * flag and failure details) so a transient checkpoint write failure on the
   * poller never sends a 503 that pulls the whole service out of rotation.
   * Use GET /health/checkpoint for the authoritative checkpoint state.
   */
  private async eventPollerCheckpointIndicator(): Promise<HealthIndicatorResult> {
    const status = await this.events.getCheckpointStatus();
    return {
      event_poller_checkpoint: {
        status: 'up',
        checkpointHealthy: status.healthy,
        lastProcessedLedger: status.lastProcessedLedger,
        persistedLedger: status.persistedLedger,
        lastPolledAt: status.lastPolledAt,
        resumedFromCheckpoint: status.resumedFromCheckpoint,
        consecutiveWriteFailures: status.consecutiveWriteFailures,
        lastWriteError: status.lastWriteError,
        unknownEvents: status.decoding?.unknownEvents ?? 0,
        eventDecodeFailures: status.decoding?.decodeFailures ?? 0,
      },
    };
  }

  private async virusScannerIndicator(): Promise<HealthIndicatorResult> {
    const scanner = this.virusScan.getScannerStatus();
    const result: HealthIndicatorResult = {
      virus_scanner: {
        status: scanner.enabled && !scanner.available ? 'down' : 'up',
        enabled: scanner.enabled,
        available: scanner.available,
      },
    };

    if (scanner.enabled && !scanner.available) {
      throw new HealthCheckError('Virus scanner is unavailable', result);
    }

    return result;
  }

  /**
   * Probes all configured Stellar RPC endpoints and reports their status.
   * The aggregate health check passes even when some (but not all) endpoints
   * are down, since failover handles the degraded state. All endpoints down
   * raises a 503 so the readiness probe pulls the pod out of rotation.
   */
  private async stellarRpcIndicator(): Promise<HealthIndicatorResult> {
    const { allHealthy, endpoints } = await this.stellar.probeAllEndpoints();

    const result: HealthIndicatorResult = {
      stellar_rpc: {
        status: endpoints.some((e) => e.healthy) ? 'up' : 'down',
        allHealthy,
        endpoints: endpoints.map((e) => ({
          url: e.url,
          healthy: e.healthy,
          latencyMs: e.latencyMs,
          lastError: e.lastError,
        })),
      },
    };

    if (!endpoints.some((e) => e.healthy)) {
      throw new HealthCheckError('All Stellar RPC endpoints are unavailable', result);
    }

    return result;
  }

  @Get('rpc')
  @ApiOperation({ summary: 'Stellar RPC endpoint health (last probe result)' })
  rpcHealth() {
    return this.stellar.getRpcHealthStatus();
  }
}