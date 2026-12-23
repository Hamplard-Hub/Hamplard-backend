import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CONTRACT_EVENT_PAGE_LIMIT, StellarService } from '../../common/stellar/stellar.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CoursesService } from '../courses/courses.service';
import { CronMonitorService } from '../cron-monitor/cron-monitor.service';
import { PathCertificatesService } from '../certificates/path-certificates.service';
import { NotificationType, DisputeStatus } from '@prisma/client';
import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import * as Sentry from '@sentry/node';
import {
  CertificateIssuedEvent,
  CertificateRevokedEvent,
  ContractEventDecodeError,
  CourseCompletedEvent,
  CourseIdEvent,
  CourseRegisteredEvent,
  DecodedContractEvent,
  StudentEnrolledEvent,
  UnknownContractEventError,
  decodeContractEvent,
  parseEventVersion,
} from './decoders/contract-event-decoders';

/** Fixed primary key for the singleton poller checkpoint row. */
export const EVENT_POLLER_CHECKPOINT_KEY = 'stellar-event-poller';

/** Number of ledgers to rewind behind the chain tip on a cold start. */
const COLD_START_LOOKBACK = 10;

/** Max length of the persisted handler error string. */
const MAX_HANDLER_ERROR_LENGTH = 500;
export const MAX_HANDLER_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 5_000;
const RETRY_MAX_DELAY_MS = 5 * 60_000;
/** SchedulerRegistry name of the poll interval (issue #229). */
export const EVENT_POLLER_INTERVAL_NAME = 'stellar-event-poller';
export const EVENT_RETRY_INTERVAL_NAME = 'stellar-event-retries';

/** Poll interval used when EVENT_POLLING_INTERVAL_MS is unset or invalid. */
export const DEFAULT_EVENT_POLLING_INTERVAL_MS = 5000;

export interface CheckpointStatus {
  key: string;
  /** Ledger the running process will poll from next. */
  lastProcessedLedger: number;
  /** Token of the last event processed while a ledger range is being drained. */
  lastProcessedCursor: string | null;
  /** Ledger currently persisted in the database (null if never written). */
  persistedLedger: number | null;
  persistedCursor: string | null;
  lastPolledAt: Date | null;
  /** How the poller obtained its starting ledger on the last boot. */
  resumedFromCheckpoint: boolean;
  consecutiveWriteFailures: number;
  lastWriteError: string | null;
  /** true when the last checkpoint write succeeded. */
  healthy: boolean;
  /** Contract events that could not be dispatched since boot (issue #597). */
  decoding: EventDecodingStats;
}

export interface EventDecodingStats {
  /** Events whose name has no decoder. */
  unknownEvents: number;
  /** Known events whose payload did not match any supported version. */
  decodeFailures: number;
  /** Per event name: `{ unknown, failed }` counts. */
  byEvent: Record<string, { unknown: number; failed: number }>;
}

/** Counters for events the decoders could not handle (Issue #597). */
export interface EventDecodingStats {
  /** Events whose name has no registered decoder, keyed by event name. */
  unknownEvents: Record<string, number>;
  /** Known events whose payload failed to decode, keyed by event name. */
  decodeFailures: Record<string, number>;
  lastFailureAt: Date | null;
  lastFailure: string | null;
}

/**
 * EventsService
 *
 * Polls Stellar RPC every EVENT_POLLING_INTERVAL_MS (default 5s) for Hamplard
 * contract events:
 *
 *   - course_registered    → log, backend already has the record from POST /courses
 *   - course_approved      → update course status in DB
 *   - student_enrolled     → reconcile with the API enrollment (no double counting)
 *   - course_completed     → trigger certificate issuance flow
 *   - certificate_issued   → update DB txHash, notify student
 *   - certificate_revoked  → update DB flag
 *   - course_paused        → update course status
 *   - course_archived      → update course status
 *
 * Payloads are decoded by the versioned decoders in
 * `decoders/contract-event-decoders.ts` (Issue #597). Unknown or undecodable
 * events are counted, alerted (log + Sentry) and dead-lettered rather than
 * skipped; see getDecodingStats() / GET /events/decoding-stats.
 *
 * Payloads are decoded by the versioned per-event decoders in
 * `contract-event-decoders.ts` (issue #597). Unknown events and payloads that
 * match no supported version are counted (see `decoding` on
 * GET /health/checkpoint), alerted via logs + Sentry and dead-lettered.
 *
 * The event cursor is persisted after each event. Once all available pages are
 * drained, the checkpoint moves to the next ledger and clears the cursor.
 */
@Injectable()
export class EventsService implements OnModuleInit, OnModuleDestroy {
  private static readonly EXTENDED_EVENTS = new Set<string>([
    'dispute_escalated', 'arbitration_resolved',
    'waitlist_joined', 'waitlist_left', 'waitlist_ready',
    'co_instructors_proposed', 'co_instructor_accepted',
    'course_updated', 'refund_processed', 'enrollment_expired', 'batch_enrolled',
  ]);

  private readonly logger = new Logger(EventsService.name);
  private lastProcessedLedger = 0;
  private lastProcessedCursor: string | null = null;

  /** Re-entrancy guard — true while a poll is running (issue #229). */
  private isPolling = false;

  // Checkpoint bookkeeping (in-memory mirror of the DB row).
  private resumedFromCheckpoint = false;
  private consecutiveWriteFailures = 0;
  private lastWriteError: string | null = null;
  private lastPolledAt: Date | null = null;
  private pollExecutionCount = 0;

  // Decoder failure counters (Issue #597) — exposed via getDecodingStats().
  private readonly unknownEventCounts = new Map<string, number>();
  private readonly decodeFailureCounts = new Map<string, number>();
  private lastDecodeFailureAt: Date | null = null;
  private lastDecodeFailure: string | null = null;

  // Unknown / undecodable event counters (issue #597).
  private unknownEventCount = 0;
  private decodeFailureCount = 0;
  private readonly decodeIssuesByEvent = new Map<string, { unknown: number; failed: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stellar: StellarService,
    private readonly notifications: NotificationsService,
    private readonly courses: CoursesService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    @Optional() private readonly cronMonitor?: CronMonitorService,
    @Optional() private readonly pathCertificates?: PathCertificatesService,
  ) {}

  async onModuleInit() {
    await this.initCheckpoint();
    this.startPolling();
    this.startRetrying();
  }

  onModuleDestroy() {
    if (this.schedulerRegistry.doesExist('interval', EVENT_POLLER_INTERVAL_NAME)) {
      this.schedulerRegistry.deleteInterval(EVENT_POLLER_INTERVAL_NAME);
    }
    if (this.schedulerRegistry.doesExist('interval', EVENT_RETRY_INTERVAL_NAME)) {
      this.schedulerRegistry.deleteInterval(EVENT_RETRY_INTERVAL_NAME);
    }
  }

  /** Poll interval from EVENT_POLLING_INTERVAL_MS, falling back to 5000 ms. */
  getPollingIntervalMs(): number {
    const raw = Number(this.config.get('EVENT_POLLING_INTERVAL_MS'));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EVENT_POLLING_INTERVAL_MS;
  }

  /** Registers the poll loop with SchedulerRegistry (replaces the fixed 5s @Cron). */
  private startPolling(): void {
    if (this.schedulerRegistry.doesExist('interval', EVENT_POLLER_INTERVAL_NAME)) return;

    const intervalMs = this.getPollingIntervalMs();
    const interval = setInterval(() => {
      void this.pollEvents();
    }, intervalMs);
    this.schedulerRegistry.addInterval(EVENT_POLLER_INTERVAL_NAME, interval);
    this.logger.log(`Event poller scheduled every ${intervalMs} ms`);
  }

  private startRetrying(): void {
    if (this.schedulerRegistry.doesExist('interval', EVENT_RETRY_INTERVAL_NAME)) return;
    const interval = setInterval(() => {
      void this.retryFailedEvents();
    }, RETRY_BASE_DELAY_MS);
    this.schedulerRegistry.addInterval(EVENT_RETRY_INTERVAL_NAME, interval);
  }

  private async initCheckpoint() {
    const checkpoint = await this.loadCheckpoint();
    let latestLedger: number | null = null;
    try {
      latestLedger = await this.stellar.getLatestLedger();
    } catch {
      this.logger.warn('Could not fetch latest ledger on init');
    }

    if (checkpoint && checkpoint.lastProcessedLedger > 0) {
      // Guard against a corrupt / stale checkpoint that points past the chain
      // tip (e.g. restored from another network) — fall back to a cold start.
      if (latestLedger !== null && checkpoint.lastProcessedLedger > latestLedger + 1) {
        this.lastProcessedLedger = Math.max(1, latestLedger - COLD_START_LOOKBACK);
        this.lastProcessedCursor = null;
        this.resumedFromCheckpoint = false;
        this.logger.warn(
          `Persisted checkpoint ledger ${checkpoint.lastProcessedLedger} is ahead of ` +
            `chain tip ${latestLedger}; ignoring it and restarting near the tip at ` +
            `${this.lastProcessedLedger}`,
        );
      } else {
        this.lastProcessedLedger = checkpoint.lastProcessedLedger;
        this.lastProcessedCursor = checkpoint.lastProcessedCursor;
        this.resumedFromCheckpoint = true;
        this.logger.log(
          `Resumed event poller from persisted ${this.lastProcessedCursor ? 'event cursor' : `ledger ${this.lastProcessedLedger}`}`,
        );
      }
      return;
    }

    // Cold start — no usable checkpoint yet.
    this.lastProcessedLedger =
      latestLedger !== null ? Math.max(1, latestLedger - COLD_START_LOOKBACK) : 1;
    this.resumedFromCheckpoint = false;
    this.logger.log(`Event poller initialised at ledger ${this.lastProcessedLedger}`);
    await this.persistCheckpoint();
  }

  async pollEvents() {
    this.pollExecutionCount++;
    const shouldRecordInMonitor = this.cronMonitor && this.pollExecutionCount % 60 === 1;
    if (shouldRecordInMonitor && this.cronMonitor) {
      return this.cronMonitor.run('stellar-event-poller-sample', () => this.executePoll());
    }
    return this.executePoll();
  }

  private async executePoll() {
    // Issue #229 — a slow RPC/DB round-trip must not let ticks overlap, which
    // would process the same ledger range twice.
    if (this.isPolling) {
      this.logger.debug('Previous event poll still running; skipping this tick');
      return;
    }
    this.isPolling = true;

    try {
      let latestLedger: number | null = null;
      try {
        latestLedger = await this.stellar.getLatestLedger();
      } catch {
        this.logger.warn('Could not fetch latest ledger during poll');
      }

      // RPC rejects a start ledger beyond its current tip. A cursor already
      // identifies an event within the retained range, so it needs no check.
      if (
        !this.lastProcessedCursor &&
        latestLedger !== null &&
        this.lastProcessedLedger > latestLedger
      ) {
        this.logger.warn(
          `Checkpoint ledger ${this.lastProcessedLedger} is ahead of latest ${latestLedger}`,
        );
        return;
      }

      let count = 0;
      while (true) {
        let page;
        try {
          page = await this.stellar.fetchContractEvents(
            this.lastProcessedLedger,
            this.lastProcessedCursor ?? undefined,
          );
        } catch (error) {
          const errorMessage = error?.message ?? String(error);

          // Issue #228: Detect "start ledger out of range" error
          if (
            errorMessage.includes('start ledger out of range') ||
            errorMessage.includes('startLedger') ||
            errorMessage.includes('too old')
          ) {
            this.logger.error(
              `Event poller hit "start ledger out of range" error at ledger ${this.lastProcessedLedger}. ` +
                `This means the RPC retention window no longer includes that ledger. ` +
                `Jumping to the oldest available ledger (near the current tip).`,
            );

            // Jump to a safe ledger near the current chain tip
            if (latestLedger !== null) {
              this.lastProcessedLedger = Math.max(1, latestLedger - COLD_START_LOOKBACK);
            } else {
              this.lastProcessedLedger = 1;
            }
            this.lastProcessedCursor = null;

            // Persist the recovery
            await this.persistCheckpoint();
            return; // Retry on the next poll tick
          }

          throw error;
        }

        const events = page.events ?? [];

        // Issue #228: When a poll returns no events, advance the checkpoint to
        // the latest ledger returned by RPC so we don't get stuck.
        if (events.length === 0 && page.latestLedger) {
          this.lastProcessedLedger = Math.max(this.lastProcessedLedger, page.latestLedger + 1);
          this.lastProcessedCursor = null;
          this.logger.debug(
            `Empty poll; advanced checkpoint to ledger ${this.lastProcessedLedger}`,
          );
          break;
        }

        for (const event of events) {
          const isNew = await this.processEvent(event);
          // Only advance the checkpoint past an event once it has been
          // durably recorded; a duplicate (already-seen) event is safe to
          // skip past since its row already exists.
          if (isNew) {
            this.lastProcessedLedger = Math.max(this.lastProcessedLedger, event.ledger + 1);
          }
          if (!event.pagingToken || event.pagingToken === this.lastProcessedCursor) {
            throw new Error('RPC event has no advancing paging token');
          }
          this.lastProcessedLedger = Math.max(this.lastProcessedLedger, event.ledger + 1);
          this.lastProcessedCursor = event.pagingToken;
          // A crash in the middle of a full page must resume at this event,
          // rather than skipping the rest of its ledger.
          await this.persistCheckpoint();
          count += 1;
        }

        if (events.length < CONTRACT_EVENT_PAGE_LIMIT) {
          // The range through latestLedger has been fully scanned. Start at
          // the next ledger so an idle poller never holds an expiring cursor.
          this.lastProcessedLedger = Math.max(this.lastProcessedLedger, page.latestLedger + 1);
          this.lastProcessedCursor = null;
          break;
        }
      }
      if (count) this.logger.log(`Processed ${count} chain event(s)`);
    } catch (error) {
      this.logger.error('Event polling failed', error.message);
    } finally {
      // Persist progress even when a poll finds nothing — a checkpoint write
      // failure is logged but never allowed to stop the poll loop.
      this.lastPolledAt = new Date();
      try {
        await this.persistCheckpoint();
      } finally {
        this.isPolling = false;
      }
    }
  }

  // ----------------------------------------------------------
  // CHECKPOINT PERSISTENCE (Issue #80 — crash recovery)
  // ----------------------------------------------------------

  /** Read the persisted checkpoint row, tolerating any DB error. */
  private async loadCheckpoint() {
    try {
      return await this.prisma.eventPollerCheckpoint.findUnique({
        where: { key: EVENT_POLLER_CHECKPOINT_KEY },
      });
    } catch (error) {
      this.logger.error('Could not read event poller checkpoint', error.message);
      return null;
    }
  }

  /**
   * Write the current event position to the checkpoint row. Best-effort: a failure
   * increments the failure counter and is surfaced via the health endpoint,
   * but is swallowed so polling keeps running.
   */
  private async persistCheckpoint(): Promise<void> {
    try {
      await this.prisma.eventPollerCheckpoint.upsert({
        where: { key: EVENT_POLLER_CHECKPOINT_KEY },
        create: {
          key: EVENT_POLLER_CHECKPOINT_KEY,
          lastProcessedLedger: this.lastProcessedLedger,
          lastProcessedCursor: this.lastProcessedCursor,
          lastPolledAt: this.lastPolledAt,
        },
        update: {
          lastProcessedLedger: this.lastProcessedLedger,
          lastProcessedCursor: this.lastProcessedCursor,
          lastPolledAt: this.lastPolledAt,
          lastWriteError: null,
          consecutiveWriteFailures: 0,
        },
      });
      this.consecutiveWriteFailures = 0;
      this.lastWriteError = null;
    } catch (error) {
      this.consecutiveWriteFailures += 1;
      this.lastWriteError = error?.message ?? String(error);
      this.logger.error(
        `Failed to persist event checkpoint (consecutive failure ` +
          `#${this.consecutiveWriteFailures}); polling continues`,
        this.lastWriteError,
      );
      // Try to record the failure on the row itself, but do not care if this
      // also fails — the poll loop must not be blocked by checkpoint I/O.
      try {
        await this.prisma.eventPollerCheckpoint.updateMany({
          where: { key: EVENT_POLLER_CHECKPOINT_KEY },
          data: {
            lastWriteError: this.lastWriteError.slice(0, 500),
            consecutiveWriteFailures: this.consecutiveWriteFailures,
          },
        });
      } catch {
        /* already logged above */
      }
    }
  }

  /** Current checkpoint state, exposed through GET /health/checkpoint. */
  async getCheckpointStatus(): Promise<CheckpointStatus> {
    let persisted: Awaited<ReturnType<typeof this.loadCheckpoint>> = null;
    try {
      persisted = await this.prisma.eventPollerCheckpoint.findUnique({
        where: { key: EVENT_POLLER_CHECKPOINT_KEY },
      });
    } catch (error) {
      this.logger.error('Could not read checkpoint for health report', error.message);
    }

    return {
      key: EVENT_POLLER_CHECKPOINT_KEY,
      lastProcessedLedger: this.lastProcessedLedger,
      lastProcessedCursor: this.lastProcessedCursor,
      persistedLedger: persisted?.lastProcessedLedger ?? null,
      persistedCursor: persisted?.lastProcessedCursor ?? null,
      lastPolledAt: persisted?.lastPolledAt ?? this.lastPolledAt,
      resumedFromCheckpoint: this.resumedFromCheckpoint,
      consecutiveWriteFailures: this.consecutiveWriteFailures,
      lastWriteError: this.lastWriteError,
      healthy: this.consecutiveWriteFailures === 0,
      decoding: this.getDecodingStats(),
    };
  }

  /** Unknown / undecodable contract event counts since boot (issue #597). */
  getDecodingStats(): EventDecodingStats {
    return {
      unknownEvents: this.unknownEventCount,
      decodeFailures: this.decodeFailureCount,
      byEvent: Object.fromEntries(
        [...this.decodeIssuesByEvent.entries()].map(([name, counts]) => [name, { ...counts }]),
      ),
    };
  }

  /**
   * Persist the raw event and, if it is new, run its handler.
   *
   * Returns true when the event was newly inserted (handler was run), false
   * when it was a duplicate that was skipped.
   */
  private async processEvent(event: any): Promise<boolean> {
    const eventName = this.extractEventName(event);
    const payload = this.buildEventPayload(
      eventName,
      this.extractPayload(event),
      this.extractTopics(event),
    );
    const eventVersion = this.resolveEventVersion(
      eventName,
      payload,
      this.extractEventVersion(event),
    );

    const chainEventId = await this.saveRawEvent(eventName, event, payload, eventVersion);
    if (chainEventId === null) {
      // Duplicate event — already ingested and handled on a previous run.
      return false;
    }

    await this.runEventHandler(chainEventId, eventName, payload, 0, eventVersion);
    return true;
  }

  private async runEventHandler(
    id: string,
    eventName: string,
    payload: any,
    attemptCount: number,
    eventVersion: number | null = null,
  ) {
    let decoded: DecodedContractEvent<any>;
    // Issue #597: decode through the versioned per-event decoder. Unknown or
    // undecodable events are counted, alerted and dead-lettered instead of
    // being skipped, so they can be replayed once a decoder supports them.
    let decoded: DecodedContractEvent;
    try {
      // Events added for arbitration (#634), waitlists (#635), co-instructors
      // (#636) and capacity refresh (#637) have no versioned decoder yet; their
      // handlers validate the payload themselves.
      decoded = EventsService.EXTENDED_EVENTS.has(eventName)
        ? ({ name: eventName, data: payload } as unknown as DecodedContractEvent<any>)
        : decodeContractEvent(eventName, payload, eventVersion);
    } catch (error) {
      // Issue #597 — unknown or undecodable events are never silently
      // skipped: they are counted, alerted and dead-lettered straight away
      // (decoding is deterministic, so automatic retries cannot help). An
      // admin can retry them once a decoder for the new shape is deployed.
      await this.recordDecodeFailure(id, eventName, error);
      return;
    }

    try {
      const data = decoded.data;
      switch (decoded.name) {
        case 'course_registered':    await this.handleCourseRegistered(data); break;
        case 'course_approved':      await this.handleCourseApproved(data); break;
        case 'course_paused':        await this.handleCoursePaused(data); break;
        case 'course_archived':      await this.handleCourseArchived(data); break;
        case 'student_enrolled':     await this.handleStudentEnrolled(data); break;
        case 'course_completed':     await this.handleCourseCompleted(data); break;
        case 'certificate_issued':   await this.handleCertificateIssued(data); break;
        case 'certificate_revoked':  await this.handleCertificateRevoked(data); break;
        case 'dispute_escalated':       await this.handleDisputeEscalated(data); break;
        case 'arbitration_resolved':    await this.handleArbitrationResolved(data); break;
        case 'waitlist_joined':         await this.handleWaitlistJoined(data); break;
        case 'waitlist_left':           await this.handleWaitlistLeft(data); break;
        case 'waitlist_ready':          await this.handleWaitlistReady(data); break;
        case 'co_instructors_proposed': await this.handleCoInstructorsProposed(data); break;
        case 'co_instructor_accepted':  await this.handleCoInstructorAccepted(data); break;
        case 'course_updated':          await this.handleCourseUpdated(data); break;
        case 'refund_processed':        await this.handleCapacityInvalidation(data); break;
        case 'enrollment_expired':      await this.handleCapacityInvalidation(data); break;
        case 'batch_enrolled':          await this.handleBatchEnrolled(data); break;
        default:
          // A decoder exists but no handler was wired up — treat as a bug.
          throw new Error(`No handler registered for decoded event ${decoded.name}`);
      }
      await this.markEventProcessed(id, true, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Handler for ${eventName} failed: ${message}`);
      await this.recordHandlerFailure(id, message, attemptCount + 1);
    }
  }

  /**
   * Count and alert on an event the decoders rejected, then dead-letter it.
   */
  private async recordDecodeFailure(id: string, eventName: string, error: unknown) {
    const unknown = error instanceof UnknownContractEventError;
    const message = error instanceof Error ? error.message : String(error);
    const counts = unknown ? this.unknownEventCounts : this.decodeFailureCounts;
    const total = (counts.get(eventName) ?? 0) + 1;
    counts.set(eventName, total);
    this.lastDecodeFailureAt = new Date();
    this.lastDecodeFailure = message;

    this.logger.error(
      `[ALERT] ${unknown ? 'Unknown contract event' : 'Contract event decoding failed'}: ` +
        `${message} (chainEvent=${id}, occurrences=${total})`,
    );
    Sentry.captureMessage(
      unknown ? 'Unknown contract event' : 'Contract event decoding failed',
      {
        level: 'error',
        tags: {
          component: 'event-poller',
          eventName,
          reason: unknown ? 'unknown_event' : 'decode_failure',
        },
        extra: {
          chainEventId: id,
          message,
          occurrences: total,
          ...(error instanceof ContractEventDecodeError && { version: error.version }),
        },
      },
    );

    await this.recordHandlerFailure(id, message, MAX_HANDLER_ATTEMPTS);
  }

  /** Unknown / undecodable event counters since process start (Issue #597). */
  getDecodingStats(): EventDecodingStats {
    return {
      unknownEvents: Object.fromEntries(this.unknownEventCounts),
      decodeFailures: Object.fromEntries(this.decodeFailureCounts),
      lastFailureAt: this.lastDecodeFailureAt,
      lastFailure: this.lastDecodeFailure,
    };
  }

  /**
   * Count and alert on an event that has no decoder or whose payload does not
   * match a supported version, and dead-letter it straight away: retrying
   * cannot succeed until a decoder for its shape ships, after which it can be
   * replayed through POST /events/:id/retry.
   */
  private async recordUndecodableEvent(
    id: string,
    eventName: string,
    error: UnknownContractEventError | ContractEventDecodeError,
  ) {
    const unknown = error instanceof UnknownContractEventError;
    const counts = this.decodeIssuesByEvent.get(eventName) ?? { unknown: 0, failed: 0 };
    if (unknown) {
      this.unknownEventCount += 1;
      counts.unknown += 1;
    } else {
      this.decodeFailureCount += 1;
      counts.failed += 1;
    }
    this.decodeIssuesByEvent.set(eventName, counts);

    this.logger.error(
      `${unknown ? 'Unknown contract event' : 'Contract event decoding failed'} ` +
        `(${eventName}, chain event ${id}): ${error.message}`,
    );
    Sentry.captureMessage(error.message, {
      level: 'error',
      tags: {
        component: 'stellar-event-poller',
        reason: unknown ? 'unknown_event' : 'decode_failure',
        eventName,
      },
      extra: { chainEventId: id },
    });

    await this.recordHandlerFailure(id, error.message, MAX_HANDLER_ATTEMPTS);
  }

  async retryFailedEvents() {
    try {
      const events = await this.prisma.chainEvent.findMany({
        where: {
          processed: false,
          attemptCount: { lt: MAX_HANDLER_ATTEMPTS },
          OR: [{ retryAt: null }, { retryAt: { lte: new Date() } }],
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });

      for (const event of events) {
        await this.runEventHandler(
          event.id,
          event.eventName,
          event.payload,
          event.attemptCount,
          event.eventVersion ?? null,
        );
      }
    } catch (error) {
      this.logger.error(
        'Failed to retry chain event handlers',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  async findDeadLetterEvents(page = 1, limit = 20) {
    const parsedPage = Number(page);
    const parsedLimit = Number(limit);
    const safePage = Number.isFinite(parsedPage) ? Math.max(1, Math.floor(parsedPage)) : 1;
    const safeLimit = Number.isFinite(parsedLimit)
      ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
      : 20;
    const where = {
      processed: false,
      attemptCount: { gte: MAX_HANDLER_ATTEMPTS },
    };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.chainEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.chainEvent.count({ where }),
    ]);
    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async retryDeadLetterEvent(id: string) {
    const event = await this.prisma.chainEvent.findUnique({ where: { id } });
    if (!event) throw new NotFoundException('Chain event not found');
    if (event.processed || event.attemptCount < MAX_HANDLER_ATTEMPTS) {
      throw new BadRequestException('Only dead-lettered events can be retried');
    }

    await this.prisma.chainEvent.update({
      where: { id },
      data: { attemptCount: 0, retryAt: null },
    });
    await this.runEventHandler(
      id,
      event.eventName,
      event.payload,
      0,
      event.eventVersion ?? null,
    );
    return this.prisma.chainEvent.findUnique({ where: { id } });
  }

  // ----------------------------------------------------------
  // EVENT HANDLERS
  // ----------------------------------------------------------

  private async handleCourseRegistered(event: CourseRegisteredEvent) {
    this.logger.log(`Course registered on-chain: ${event.courseId}`);
    // No DB update needed — course was created via POST /courses already
  }

  private async handleCourseApproved({ courseId }: CourseIdEvent) {
    this.logger.log(`Course approved on-chain: ${courseId}`);
    // Sync status — safety net for cases where admin called approve_course
    // on-chain without going through the backend endpoint. Issue #232: the
    // transition also indexes the course for search and purges list caches.
    await this.courses.approveCourse(courseId);
  }

  private async handleCoursePaused({ courseId }: CourseIdEvent) {
    this.logger.log(`Course paused on-chain: ${courseId}`);
    await this.courses.pauseCourse(courseId);
  }

  private async handleCourseArchived({ courseId }: CourseIdEvent) {
    this.logger.log(`Course archived on-chain: ${courseId}`);
    await this.courses.archiveCourse(courseId);
  }

  private async handleStudentEnrolled({ courseId, student: studentAddress }: StudentEnrolledEvent) {
    this.logger.log(`Student enrolled on-chain: ${studentAddress} → ${courseId}`);
    // Issue #231 — EnrollmentsService.create() (POST /enrollments) owns the
    // enrollment row and the totalEnrollments/totalRevenue increment. This
    // handler only reconciles, so a (student, course) pair is never counted
    // twice — including when the same event is replayed after a restart.
    const student = await this.prisma.user.findUnique({
      where: { stellarAddress: studentAddress },
      select: { id: true },
    });
    const enrollment = student
      ? await this.prisma.enrollment.findUnique({
          where: { studentId_courseId: { studentId: student.id, courseId } },
          select: { id: true },
        })
      : null;

    if (enrollment) {
      this.logger.debug(
        `Enrollment ${enrollment.id} already registered via API; skipping stat update`,
      );
    } else {
      // No backend record yet — POST /enrollments creates it and updates the
      // stats when it lands, so incrementing here would double count.
      this.logger.warn(
        `On-chain enrollment ${studentAddress} → ${courseId} has no backend record yet; ` +
          'awaiting API registration',
      );
    }

    // #635 — an enrollment retires any waitlist entry for this pair (the
    // contract drops enrolled students from its own list silently).
    if (student) {
      await this.prisma.waitlistEntry.updateMany({
        where: {
          courseId: String(courseId),
          studentId: student.id,
          status: { in: ['WAITING', 'READY'] },
        },
        data: { status: 'ENROLLED' },
      });
    }

    // #637 — this enrollment consumed a seat; refresh the cached capacity.
    await this.courses.invalidateCourseCapacity(String(courseId));
  }

  private async handleCourseCompleted({ courseId, student: studentAddress }: CourseCompletedEvent) {
    this.logger.log(`Course completed on-chain: ${studentAddress} completed ${courseId}`);

    // Find the student and update enrollment status
    const student = await this.prisma.user.findUnique({
      where: { stellarAddress: studentAddress },
    });
    if (!student) return;

    await this.prisma.enrollment.updateMany({
      where: { studentId: student.id, courseId },
      data: { status: 'COMPLETED', completedAt: new Date(), progressPercent: 100 },
    });

    await this.pathCertificates?.issueForCompletedCourse(student.id, courseId);

    await this.notifications.notifyUser(
      student.id,
      NotificationType.COURSE_COMPLETED,
      'Course completed! 🎉',
      `You have completed the course. Your certificate will be issued shortly.`,
      { courseId },
    );
  }

  private async handleCertificateIssued({
    certificateId,
    student: studentAddress,
    courseId,
  }: CertificateIssuedEvent) {
    this.logger.log(`Certificate issued on-chain: ${certificateId}`);

    const student = await this.prisma.user.findUnique({
      where: { stellarAddress: studentAddress },
    });
    if (student) {
      await this.notifications.notifyUser(
        student.id,
        NotificationType.CERTIFICATE_ISSUED,
        '🎓 Your certificate is on-chain!',
        `Your certificate (ID: ${certificateId}) has been permanently recorded on the Stellar blockchain.`,
        { certificateId, courseId },
      );
    }
  }

  private async handleCertificateRevoked({ certificateId }: CertificateRevokedEvent) {
    this.logger.log(`Certificate revoked on-chain: ${certificateId}`);
    await this.prisma.certificate.updateMany({
      where: { id: certificateId },
      data: { isRevoked: true },
    });
  }

  // ----------------------------------------------------------
  // #634 — ARBITRATION (dispute_escalated / arbitration_resolved)
  // ----------------------------------------------------------

  /**
   * dispute_escalated — topics: (name, course_id, case_id),
   * data: (caller, course_id, fee_paid).
   *
   * Creates the Dispute with the contract's case id and links it to the
   * caller's enrollment when one exists. Upsert on the unique onChainCaseId
   * makes replay a no-op.
   */
  private async handleDisputeEscalated(payload: any) {
    const { caseId, courseId, caller, feePaid } = payload ?? {};
    if (!caseId || !courseId || !caller) {
      // Malformed payload — fail into the retry/dead-letter pipeline with
      // enough context to investigate rather than silently dropping the case.
      throw new Error(
        `dispute_escalated missing required fields (caseId=${caseId ?? 'null'}, ` +
          `courseId=${courseId ?? 'null'}, caller=${caller ?? 'null'})`,
      );
    }

    const filedBy = await this.prisma.user.findUnique({
      where: { stellarAddress: String(caller) },
      select: { id: true },
    });
    if (!filedBy) {
      throw new Error(
        `dispute_escalated: no backend user for on-chain address ${caller} ` + `(case ${caseId})`,
      );
    }

    // Contract key is (caller, course_id); link the enrollment when the
    // escalator is an enrolled student of that course.
    const enrollment = await this.prisma.enrollment.findUnique({
      where: {
        studentId_courseId: { studentId: filedBy.id, courseId: String(courseId) },
      },
      select: { id: true },
    });

    const created = await this.prisma.dispute.upsert({
      where: { onChainCaseId: String(caseId) },
      create: {
        filedById: filedBy.id,
        referenceType: enrollment ? 'ENROLLMENT' : 'PAYMENT',
        referenceId: enrollment?.id ?? String(caseId),
        subject: `On-chain arbitration case ${caseId}`,
        description:
          `Escalated to arbitration on-chain for course ${courseId}. ` +
          `Arbitration fee: ${feePaid ?? 'unknown'}.`,
        status: 'OPEN',
        onChainCaseId: String(caseId),
        onChainCourseId: String(courseId),
        onChainCaller: String(caller),
      },
      update: {}, // replayed escalation — the first record wins
    });

    this.logger.log(
      `Arbitration case ${caseId} indexed (dispute ${created.id}, ` +
        `enrollment ${enrollment?.id ?? 'none'})`,
    );
  }

  /**
   * arbitration_resolved — data: (caller, course_id, for_student, admin).
   * The event carries no case id, so the dispute is located through the
   * contract's (caller, course_id) case key stored at escalation time.
   *
   * A missing escalation (not yet indexed) throws, which routes the event
   * through the existing backoff retry / dead-letter pipeline instead of
   * dropping the resolution. Terminal-status disputes are left untouched so
   * redelivery is a no-op.
   */
  private async handleArbitrationResolved(payload: any) {
    const { caller, courseId, forStudent, admin } = payload ?? {};
    if (!caller || !courseId) {
      throw new Error(
        `arbitration_resolved missing required fields (caller=${caller ?? 'null'}, ` +
          `courseId=${courseId ?? 'null'})`,
      );
    }

    const dispute = await this.prisma.dispute.findFirst({
      where: { onChainCourseId: String(courseId), onChainCaller: String(caller) },
      orderBy: { createdAt: 'desc' },
    });
    if (!dispute) {
      // Out-of-order delivery: the escalation has not been indexed yet.
      throw new Error(
        `arbitration_resolved: no indexed dispute for caller ${caller} on ` +
          `course ${courseId}; deferring until the escalation event is processed`,
      );
    }

    const resolvable: DisputeStatus[] = [DisputeStatus.OPEN, DisputeStatus.UNDER_REVIEW];
    if (!resolvable.includes(dispute.status)) {
      this.logger.log(
        `Dispute ${dispute.id} already ${dispute.status}; ignoring replayed ` +
          `arbitration_resolved for ${caller}/${courseId}`,
      );
      return;
    }

    // The contract's outcome: resolved for the student (fee refunded) or for
    // the instructor (fee paid out). Record it in adminNotes alongside the
    // terminal status.
    const resolvedForStudent = forStudent === true || forStudent === 'true';
    const outcome = resolvedForStudent ? 'student' : 'instructor';

    let resolvedById: string | null = null;
    if (admin) {
      const adminUser = await this.prisma.user.findUnique({
        where: { stellarAddress: String(admin) },
        select: { id: true },
      });
      resolvedById = adminUser?.id ?? null;
    }

    await this.prisma.dispute.updateMany({
      where: { id: dispute.id, status: { in: resolvable } },
      data: {
        status: resolvedForStudent ? DisputeStatus.RESOLVED : DisputeStatus.REJECTED,
        resolvedAt: new Date(),
        resolvedById,
        adminNotes: `Resolved on-chain for the ${outcome} ` + `(case ${dispute.onChainCaseId}).`,
      },
    });

    this.logger.log(`Arbitration case ${dispute.onChainCaseId} resolved for ${outcome}`);
  }

  // ----------------------------------------------------------
  // #635 — WAITLISTS (waitlist_joined / waitlist_left / waitlist_ready)
  // ----------------------------------------------------------

  /** Resolve a stellar address to a backend user, or throw for retry. */
  private async requireUserByAddress(address: string, context: string) {
    const user = await this.prisma.user.findUnique({
      where: { stellarAddress: String(address) },
      select: { id: true },
    });
    if (!user) {
      throw new Error(`${context}: no backend user for on-chain address ${address}`);
    }
    return user;
  }

  /** waitlist_joined — data: (student, course_id). FIFO: a rejoin resets the
   *  enqueue time so the student moves to the back, like the contract's
   *  Vec push_back. Upsert on (courseId, studentId) makes replay a no-op. */
  private async handleWaitlistJoined(payload: any) {
    const { student, courseId } = payload ?? {};
    if (!student || !courseId) {
      throw new Error(
        `waitlist_joined missing required fields (student=${student ?? 'null'}, ` +
          `courseId=${courseId ?? 'null'})`,
      );
    }
    const user = await this.requireUserByAddress(String(student), 'waitlist_joined');

    await this.prisma.waitlistEntry.upsert({
      where: { courseId_studentId: { courseId: String(courseId), studentId: user.id } },
      create: {
        courseId: String(courseId),
        studentId: user.id,
        status: 'WAITING',
        enqueuedAt: new Date(),
      },
      update: { status: 'WAITING', enqueuedAt: new Date(), readyAt: null },
    });
  }

  /** waitlist_left — data: (student, course_id). Guarded update: replaying
   *  the event changes nothing (count 0), so ordering glitches are safe. */
  private async handleWaitlistLeft(payload: any) {
    const { student, courseId } = payload ?? {};
    if (!student || !courseId) {
      throw new Error(
        `waitlist_left missing required fields (student=${student ?? 'null'}, ` +
          `courseId=${courseId ?? 'null'})`,
      );
    }
    const user = await this.prisma.user.findUnique({
      where: { stellarAddress: String(student) },
      select: { id: true },
    });
    if (!user) return; // address never joined through the backend — nothing to remove

    await this.prisma.waitlistEntry.updateMany({
      where: {
        courseId: String(courseId),
        studentId: user.id,
        status: { in: ['WAITING', 'READY'] },
      },
      data: { status: 'LEFT' },
    });
  }

  /**
   * waitlist_ready — data: (student, course_id). A seat became available;
   * this is NOT an enrollment. Only the WAITING → READY transition notifies,
   * so a replayed event can never double-notify, and only the promoted
   * student is contacted.
   */
  private async handleWaitlistReady(payload: any) {
    const { student, courseId } = payload ?? {};
    if (!student || !courseId) {
      throw new Error(
        `waitlist_ready missing required fields (student=${student ?? 'null'}, ` +
          `courseId=${courseId ?? 'null'})`,
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { stellarAddress: String(student) },
      select: { id: true },
    });
    if (!user) {
      // No backend row can exist without a user (FK), so nothing to notify.
      this.logger.warn(`waitlist_ready: no backend user for ${student} on course ${courseId}`);
      return;
    }

    const transitioned = await this.prisma.waitlistEntry.updateMany({
      where: {
        courseId: String(courseId),
        studentId: user.id,
        status: 'WAITING',
      },
      data: { status: 'READY', readyAt: new Date() },
    });
    if (transitioned.count === 0) {
      this.logger.debug(
        `waitlist_ready for ${student}/${courseId} already applied; skipping notification`,
      );
      return;
    }

    const course = await this.prisma.course.findUnique({
      where: { id: String(courseId) },
      select: { title: true },
    });
    const title = course?.title ?? 'a course you are waitlisted for';

    await this.notifications.notifyUser(
      user.id,
      NotificationType.WAITLIST_READY,
      `A seat opened in "${title}"!`,
      `A seat just opened in "${title}" and you are next on the waitlist. ` +
        `Enroll now to claim it — your spot is not held automatically.`,
      { courseId: String(courseId), status: 'READY' },
    );
  }

  // ----------------------------------------------------------
  // #636 — CO-INSTRUCTORS (co_instructors_proposed / co_instructor_accepted)
  // ----------------------------------------------------------

  /**
   * co_instructors_proposed — data: (course_id, [{address, share_bps}...], ledger_seq).
   *
   * Mirrors `set_co_instructors`: the proposal replaces the entire pending
   * list, drops addresses absent from the new list (REVOKED) and re-pends
   * previously accepted co-instructors (the contract clears the accepted
   * list until each address re-accepts). Invitees are notified once, on the
   * transition into PENDING.
   */
  private async handleCoInstructorsProposed(payload: any) {
    const { courseId, coInstructors } = payload ?? {};
    if (!courseId || !Array.isArray(coInstructors)) {
      throw new Error(
        `co_instructors_proposed missing required fields (courseId=${courseId ?? 'null'})`,
      );
    }

    const course = await this.prisma.course.findUnique({
      where: { id: String(courseId) },
      select: { id: true, title: true, instructorAddress: true },
    });
    if (!course) {
      throw new Error(`co_instructors_proposed: course ${courseId} not indexed yet`);
    }

    const invited: Array<{ address: string; shareBps: number }> = [];
    for (const entry of coInstructors) {
      const address = entry?.address;
      const shareBps = Number(entry?.share_bps);
      if (!address || !Number.isFinite(shareBps)) {
        throw new Error(
          `co_instructors_proposed: malformed co-instructor entry for course ${courseId}`,
        );
      }
      invited.push({ address: String(address), shareBps });
    }
    const addresses = invited.map((i) => i.address);

    // Everything not in the new proposal is revoked (contract replaces the list).
    await this.prisma.coInstructorInvitation.updateMany({
      where: {
        courseId: course.id,
        inviteeAddress: { notIn: addresses },
        status: { not: 'REVOKED' },
      },
      data: { status: 'REVOKED' },
    });

    for (const { address, shareBps } of invited) {
      const existing = await this.prisma.coInstructorInvitation.findUnique({
        where: {
          courseId_inviteeAddress: { courseId: course.id, inviteeAddress: address },
        },
        select: { id: true, status: true },
      });

      if (!existing) {
        await this.prisma.coInstructorInvitation.create({
          data: {
            courseId: course.id,
            inviteeAddress: address,
            invitedByAddress: course.instructorAddress,
            shareBps,
            status: 'PENDING',
          },
        });
        await this.notifyCoInstructorInvitee(address, course);
      } else if (existing.status !== 'PENDING') {
        // Re-proposal after REVOKED/ACCEPTED — a fresh invitation worth notifying.
        await this.prisma.coInstructorInvitation.update({
          where: { id: existing.id },
          data: { status: 'PENDING', shareBps, acceptedAt: null },
        });
        await this.notifyCoInstructorInvitee(address, course);
      } else {
        // Same pending invitation replayed — refresh the share only, no notify.
        await this.prisma.coInstructorInvitation.update({
          where: { id: existing.id },
          data: { shareBps },
        });
      }
    }
  }

  /** Notify the invitee when a mapped backend user exists for the address. */
  private async notifyCoInstructorInvitee(
    address: string,
    course: { id: string; title: string; instructorAddress: string },
  ) {
    const invitee = await this.prisma.user.findUnique({
      where: { stellarAddress: address },
      select: { id: true },
    });
    if (!invitee) {
      // Not every contract address maps to a backend user — skip quietly.
      this.logger.log(
        `Co-instructor invitation for ${address} on ${course.id}: address has ` +
          'no backend user; skipping notification',
      );
      return;
    }

    await this.notifications.notifyUser(
      invitee.id,
      NotificationType.CO_INSTRUCTOR_INVITED,
      `You are invited to co-teach "${course.title}"`,
      `The instructor of "${course.title}" proposed you as a co-instructor. ` +
        'Accept the invitation on-chain to start receiving your revenue share.',
      { courseId: course.id, inviterAddress: course.instructorAddress },
    );
  }

  /**
   * co_instructor_accepted — data: (co_instructor, course_id, share_bps, ledger_seq).
   * Guarded transition so redelivery is a no-op; an acceptance without a
   * prior proposal row is created directly (contract state is authoritative).
   */
  private async handleCoInstructorAccepted(payload: any) {
    const { invitee, courseId, shareBps } = payload ?? {};
    if (!invitee || !courseId) {
      throw new Error(
        `co_instructor_accepted missing required fields (invitee=${invitee ?? 'null'}, ` +
          `courseId=${courseId ?? 'null'})`,
      );
    }

    const existing = await this.prisma.coInstructorInvitation.findUnique({
      where: {
        courseId_inviteeAddress: {
          courseId: String(courseId),
          inviteeAddress: String(invitee),
        },
      },
      select: { id: true, status: true, shareBps: true },
    });

    if (!existing) {
      await this.prisma.coInstructorInvitation.create({
        data: {
          courseId: String(courseId),
          inviteeAddress: String(invitee),
          shareBps: Number(shareBps ?? 0),
          status: 'ACCEPTED',
          acceptedAt: new Date(),
        },
      });
      return;
    }
    if (existing.status === 'ACCEPTED') return; // replayed acceptance

    await this.prisma.coInstructorInvitation.update({
      where: { id: existing.id },
      data: {
        status: 'ACCEPTED',
        shareBps: Number(shareBps ?? existing.shareBps ?? 0),
        acceptedAt: new Date(),
      },
    });
  }

  // ----------------------------------------------------------
  // #637 — CAPACITY CACHE REFRESH
  // ----------------------------------------------------------

  /** course_updated carries the new max_capacity (old, new in slots 5/6). */
  private async handleCourseUpdated(payload: any) {
    const courseId = payload?.courseId;
    if (!courseId) return;
    await this.courses.invalidateCourseCapacity(String(courseId));
  }

  /** Refunds and enrollment expiries free a seat (contract re-checks capacity). */
  private async handleCapacityInvalidation(payload: any) {
    const courseId = payload?.courseId;
    if (!courseId) return;
    await this.courses.invalidateCourseCapacity(String(courseId));
  }

  /** batch_enrolled carries a course id array. */
  private async handleBatchEnrolled(payload: any) {
    const courseIds = Array.isArray(payload?.courseIds) ? payload.courseIds : [];
    await Promise.all(
      courseIds.map((id: any) => this.courses.invalidateCourseCapacity(String(id))),
    );
  }

  // ----------------------------------------------------------
  // HELPERS
  // ----------------------------------------------------------

  private extractEventName(event: any): string {
    try {
      const topic = this.decodeScVal(event.topic?.[0]);
      return typeof topic === 'string' ? topic : (topic?.toString?.() ?? 'unknown');
    } catch {
      return 'unknown';
    }
  }

  private extractPayload(event: any): any {
    try {
      return event.value == null ? null : this.normalizePayload(this.decodeScVal(event.value));
    } catch {
      return null;
    }
  }

  /**
   * Explicit event version carried in the second topic as `v<N>`, e.g. topics `[symbol("course_registered"), symbol("v2")]`.
   * Returns null when the contract did not tag the event.
   */
  private extractEventVersion(event: any): number | null {
    try {
      const topic = event.topic?.[1];
      if (topic == null) return null;
      const value = this.decodeScVal(topic);
      // Only a `v`-prefixed marker counts: other topics (ids, addresses) may
      // legitimately be numeric.
      return typeof value === 'string' && /^v\d+$/i.test(value)
        ? parseEventVersion(value)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * The payload version to persist with the raw event: the explicit topic
   * version when present, otherwise the one the decoder detects from the
   * payload shape. Persisting it keeps retries on the same layout. Decode
   * errors are reported later by runEventHandler, so they are ignored here.
   */
  private resolveEventVersion(
    eventName: string,
    payload: any,
    explicitVersion: number | null,
  ): number | null {
    if (explicitVersion !== null) return explicitVersion;
    try {
      return decodeContractEvent(eventName, payload).version;
    } catch {
      return null;
    }
  }

  private decodeScVal(value: any): any {
    return decodeScVal(value);
  }

  private normalizePayload(value: any): any {
    return normalizeEventPayload(value);
  }

  /**
   * Insert the raw event, skipping if it has already been seen.
   *
   * Returns the created ChainEvent id, or null when the event was a duplicate
   * (unique constraint on eventId / txHash+eventIndex).
   */
  private async saveRawEvent(
    eventName: string,
    event: any,
    payload: any,
    eventVersion: number | null = null,
  ): Promise<string | null> {
    try {
      const courseId = typeof payload === 'string' ? payload :
        Array.isArray(payload) && typeof payload[0] === 'string' ? payload[0] :
        payload && typeof payload === 'object' && typeof (payload.course_id ?? payload.courseId) === 'string'
          ? (payload.course_id ?? payload.courseId) : null;

      const eventId = this.extractEventId(event);
      const txHash = event.txHash ?? '';
      const eventIndex = this.extractEventIndex(event);

      const created = await this.prisma.chainEvent.create({
        data: {
          eventName,
          ledger: event.ledger ?? 0,
          txHash,
          eventId,
          eventIndex,
          payload:  payload ?? {},
          eventVersion,
          courseId: courseId || undefined,
        },
      });
      return created.id;
    } catch (error) {
      // P2002 = unique constraint violation → duplicate event, skip it.
      if (error?.code === 'P2002') {
        this.logger.debug(
          `Skipping duplicate chain event ${this.extractEventId(event)} ` +
            `(txHash=${event.txHash ?? ''})`,
        );
        return null;
      }
      this.logger.error(
        'Failed to save raw event',
        error instanceof Error ? error.stack : String(error),
      );
      throw error;
    }
  }

  /**
   * Course the event refers to, read through its decoder so struct (v2)
   * payloads are indexed too. Undecodable events are still stored — without a
   * course link — and are alerted on when their handler runs.
   */
  private extractCourseId(eventName: string, payload: any): string | null {
    try {
      const { data } = decodeContractEvent(eventName, payload);
      const courseId = (data as { courseId?: unknown }).courseId;
      return typeof courseId === 'string' ? courseId : null;
    } catch {
      return null;
    }
  }

  /** Record handler outcome on the raw event row. */
  private async markEventProcessed(
    id: string,
    processed: boolean,
    handlerError: string | null,
  ): Promise<void> {
    try {
      await this.prisma.chainEvent.update({
        where: { id },
        data: {
          processed,
          processedAt: processed ? new Date() : null,
          handlerError: handlerError ? handlerError.slice(0, MAX_HANDLER_ERROR_LENGTH) : null,
          ...(processed && { retryAt: null }),
        },
      });
    } catch (error) {
      this.logger.error(
        `Failed to update processed flag for chain event ${id}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw error;
    }
  }

  private async recordHandlerFailure(id: string, message: string, attemptCount: number) {
    const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** (attemptCount - 1), RETRY_MAX_DELAY_MS);
    await this.prisma.chainEvent.update({
      where: { id },
      data: {
        processed: false,
        processedAt: null,
        attemptCount,
        retryAt: attemptCount >= MAX_HANDLER_ATTEMPTS ? null : new Date(Date.now() + delay),
        handlerError: message.slice(0, MAX_HANDLER_ERROR_LENGTH),
      },
    });
  }

  /**
   * Stable identifier for an RPC event. Prefers the RPC-provided id; falls
   * back to txHash + event index so older payloads still dedupe.
   */
  private extractEventId(event: any): string {
    if (event?.id) return String(event.id);
    const txHash = event?.txHash ?? '';
    const index = this.extractEventIndex(event);
    return `${txHash}:${index}`;
  }

  private extractEventIndex(event: any): number {
    if (typeof event?.eventIndex === 'number') return event.eventIndex;
    if (typeof event?.index === 'number') return event.index;
    if (typeof event?.pagingToken === 'string') {
      const parsed = Number(event.pagingToken);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  async findAll(courseId?: string, page = 1, limit = 20) {
    const where = courseId ? { courseId } : {};
    const [events, total] = await this.prisma.$transaction([
      this.prisma.chainEvent.findMany({
        where,
        orderBy: { ledger: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.chainEvent.count({ where }),
    ]);
    return { data: events, meta: { total, page, limit } };
  }


  /**
   * Decode every event topic. The contract's canonical schema keeps the
   * event name in topic[0] and resource ids in topic[1+] (e.g. the
   * arbitration case id lives only in topic[2] of dispute_escalated).
   */
  private extractTopics(event: any): any[] {
    const topics = event?.topic;
    if (!Array.isArray(topics)) return [];
    return topics.map((topic: any) => {
      try {
        return this.normalizePayload(this.decodeScVal(topic));
      } catch {
        return null;
      }
    });
  }

  /**
   * Merge the data tuple with the topic-carried ids into the persisted payload
   * shape each handler consumes. Events outside this map keep their raw data
   * tuple exactly as before, so existing handlers are unaffected.
   *
   * Shapes mirror the contract's actual publish() calls (Hamplard--contracts
   * contracts/hamplard/src/lib.rs) — see docs/event-conventions.md there.
   */
  private buildEventPayload(eventName: string, data: any, topics: any[]): any {
    const tuple = Array.isArray(data) ? data : [];
    switch (eventName) {
      // topics: (name, course_id, case_id); data: (caller, course_id, fee)
      case 'dispute_escalated':
        return {
          caseId: topics[2] ?? null,
          courseId: tuple[1] ?? topics[1] ?? null,
          caller: tuple[0] ?? null,
          feePaid: tuple[2] ?? null,
        };
      // data: (caller, course_id, for_student, admin)
      case 'arbitration_resolved':
        return {
          caller: tuple[0] ?? null,
          courseId: tuple[1] ?? topics[1] ?? null,
          forStudent: tuple[2] ?? null,
          admin: tuple[3] ?? null,
        };
      // data: (student, course_id)
      case 'waitlist_joined':
      case 'waitlist_left':
      case 'waitlist_ready':
        return { student: tuple[0] ?? null, courseId: tuple[1] ?? topics[1] ?? null };
      // data: (course_id, [{address, share_bps}...], ledger_seq)
      case 'co_instructors_proposed':
        return {
          courseId: tuple[0] ?? topics[1] ?? null,
          coInstructors: tuple[1] ?? [],
          ledgerSeq: tuple[2] ?? null,
        };
      // data: (co_instructor, course_id, share_bps, ledger_seq)
      case 'co_instructor_accepted':
        return {
          invitee: tuple[0] ?? null,
          courseId: tuple[1] ?? topics[1] ?? null,
          shareBps: tuple[2] ?? null,
          ledgerSeq: tuple[3] ?? null,
        };
      // data: (course_id, version, caller, old_price, new_price, old_cap, new_cap)
      case 'course_updated':
        return {
          courseId: tuple[0] ?? topics[1] ?? null,
          version: tuple[1] ?? null,
          caller: tuple[2] ?? null,
          oldPrice: tuple[3] ?? null,
          newPrice: tuple[4] ?? null,
          oldMaxCapacity: tuple[5] ?? null,
          newMaxCapacity: tuple[6] ?? null,
        };
      // data: (student, course_id, approved, admin, refund_amount, ...)
      case 'refund_processed':
        return { student: tuple[0] ?? null, courseId: tuple[1] ?? topics[1] ?? null };
      // data: (student, course_id, expired_at_ledger)
      case 'enrollment_expired':
        return { student: tuple[0] ?? null, courseId: tuple[1] ?? topics[1] ?? null };
      // data: (student, course_ids, total_paid, ledger_seq)
      case 'batch_enrolled':
        return {
          student: tuple[0] ?? null,
          courseIds: tuple[1] ?? [],
          totalPaid: tuple[2] ?? null,
        };
      default:
        return data;
    }
  }
}
