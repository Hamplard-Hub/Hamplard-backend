import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { xdr } from '@stellar/stellar-sdk';
import * as Sentry from '@sentry/node';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { StellarService } from '../../../common/stellar/stellar.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { CoursesService } from '../../courses/courses.service';
import { EventsService, MAX_HANDLER_ATTEMPTS } from '../events.service';
import {
  ContractEventDecodeError,
  UnknownContractEventError,
  decodeContractEvent,
  parseEventVersion,
} from './contract-event-decoders';
import {
  FIXTURE_INSTRUCTOR,
  FIXTURE_STUDENT,
  TOPIC_XDR,
  VALUE_XDR,
} from './__fixtures__/contract-event-xdr.fixtures';

jest.mock('../../notifications/notifications.service', () => ({
  NotificationsService: class NotificationsService {},
}));
jest.mock('../../courses/courses.service', () => ({
  CoursesService: class CoursesService {},
}));
jest.mock('@sentry/node', () => ({ captureMessage: jest.fn() }));

const scVal = (base64: string) => xdr.ScVal.fromXDR(base64, 'base64');

/** Build an RPC event the way StellarService hands it to the poller. */
const rpcEvent = (topics: string[], value: string, id = 'evt-1') => ({
  id,
  ledger: 101,
  pagingToken: '101-0',
  txHash: `tx-${id}`,
  topic: topics.map(scVal),
  value: scVal(value),
});

describe('decodeContractEvent', () => {
  it('decodes a v1 course_registered (bare course id)', () => {
    expect(decodeContractEvent('course_registered', 'COURSE-1')).toEqual({
      name: 'course_registered',
      version: 1,
      data: { courseId: 'COURSE-1' },
    });
  });

  it('detects the enriched v2 course_registered tuple by shape', () => {
    expect(
      decodeContractEvent('course_registered', ['COURSE-1', FIXTURE_INSTRUCTOR, '25000000']),
    ).toEqual({
      name: 'course_registered',
      version: 2,
      data: { courseId: 'COURSE-1', instructor: FIXTURE_INSTRUCTOR, price: '25000000' },
    });
  });

  it('honours an explicit version and rejects payloads that do not match it', () => {
    expect(() => decodeContractEvent('course_registered', 'COURSE-1', 2)).toThrow(
      ContractEventDecodeError,
    );
  });

  it('rejects an unsupported version', () => {
    expect(() => decodeContractEvent('course_paused', 'C-1', 7)).toThrow(
      /unsupported event version/,
    );
  });

  it('reads the version field of a map payload', () => {
    const decoded = decodeContractEvent('course_registered', {
      course_id: 'COURSE-1',
      instructor: FIXTURE_INSTRUCTOR,
      price: '10',
      version: 2,
    });
    expect(decoded.version).toBe(2);
    expect(decoded.data).toEqual({
      courseId: 'COURSE-1',
      instructor: FIXTURE_INSTRUCTOR,
      price: '10',
    });
  });

  it('fails on a truncated tuple instead of reading shifted positions', () => {
    expect(() =>
      decodeContractEvent('student_enrolled', ['COURSE-1', FIXTURE_STUDENT]),
    ).toThrow(ContractEventDecodeError);
  });

  it('fails on a non-integer amount', () => {
    expect(() =>
      decodeContractEvent('student_enrolled', ['COURSE-1', FIXTURE_STUDENT, 'abc']),
    ).toThrow(/not an integer amount/);
  });

  it('throws UnknownContractEventError for unregistered events', () => {
    expect(() => decodeContractEvent('RiskFeeApplied', [])).toThrow(UnknownContractEventError);
  });

  it.each([
    [2, 2],
    ['2', 2],
    ['v3', 3],
    ['V4', 4],
    ['course', null],
    [0, null],
    [null, null],
  ])('parseEventVersion(%p) → %p', (input, expected) => {
    expect(parseEventVersion(input)).toBe(expected);
  });
});

describe('EventsService decoding with XDR fixtures (Issue #597)', () => {
  let service: EventsService;
  const rows: any[] = [];
  const mockPrisma = {
    chainEvent: {
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
  };

  beforeEach(async () => {
    rows.length = 0;
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StellarService, useValue: {} },
        { provide: NotificationsService, useValue: { notifyUser: jest.fn() } },
        { provide: CoursesService, useValue: {} },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        {
          provide: SchedulerRegistry,
          useValue: { doesExist: jest.fn(), addInterval: jest.fn(), deleteInterval: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(EventsService);
    jest.clearAllMocks();
    mockPrisma.chainEvent.update.mockResolvedValue({});
    mockPrisma.chainEvent.create.mockImplementation(({ data }) => {
      rows.push(data);
      return Promise.resolve({ id: `row-${rows.length}` });
    });
  });

  const fixtures = [
    {
      topics: [TOPIC_XDR.course_registered],
      value: VALUE_XDR.courseId,
      handler: 'handleCourseRegistered',
      version: 1,
      expected: { courseId: 'COURSE-1' },
    },
    {
      topics: [TOPIC_XDR.course_registered],
      value: VALUE_XDR.courseRegisteredV2,
      handler: 'handleCourseRegistered',
      version: 2,
      expected: { courseId: 'COURSE-1', instructor: FIXTURE_INSTRUCTOR, price: '25000000' },
    },
    {
      topics: [TOPIC_XDR.course_registered, TOPIC_XDR.v2],
      value: VALUE_XDR.courseRegisteredV2,
      handler: 'handleCourseRegistered',
      version: 2,
      expected: { courseId: 'COURSE-1', instructor: FIXTURE_INSTRUCTOR, price: '25000000' },
    },
    {
      topics: [TOPIC_XDR.course_registered],
      value: VALUE_XDR.courseRegisteredV2Map,
      handler: 'handleCourseRegistered',
      version: 2,
      expected: { courseId: 'COURSE-1', instructor: FIXTURE_INSTRUCTOR, price: '25000000' },
    },
    {
      topics: [TOPIC_XDR.course_approved],
      value: VALUE_XDR.courseId,
      handler: 'handleCourseApproved',
      version: 1,
      expected: { courseId: 'COURSE-1' },
    },
    {
      topics: [TOPIC_XDR.course_paused],
      value: VALUE_XDR.courseId,
      handler: 'handleCoursePaused',
      version: 1,
      expected: { courseId: 'COURSE-1' },
    },
    {
      topics: [TOPIC_XDR.course_archived],
      value: VALUE_XDR.courseId,
      handler: 'handleCourseArchived',
      version: 1,
      expected: { courseId: 'COURSE-1' },
    },
    {
      topics: [TOPIC_XDR.student_enrolled],
      value: VALUE_XDR.studentEnrolled,
      handler: 'handleStudentEnrolled',
      version: 1,
      expected: { courseId: 'COURSE-1', student: FIXTURE_STUDENT, amountPaid: '9007199254740993' },
    },
    {
      topics: [TOPIC_XDR.course_completed],
      value: VALUE_XDR.courseCompleted,
      handler: 'handleCourseCompleted',
      version: 1,
      expected: { courseId: 'COURSE-1', student: FIXTURE_STUDENT },
    },
    {
      topics: [TOPIC_XDR.certificate_issued],
      value: VALUE_XDR.certificateIssued,
      handler: 'handleCertificateIssued',
      version: 1,
      expected: { certificateId: 'CERT-1', student: FIXTURE_STUDENT, courseId: 'COURSE-1' },
    },
    {
      topics: [TOPIC_XDR.certificate_revoked],
      value: VALUE_XDR.certificateId,
      handler: 'handleCertificateRevoked',
      version: 1,
      expected: { certificateId: 'CERT-1' },
    },
  ];

  it.each(fixtures)(
    'decodes $handler v$version from XDR',
    async ({ topics, value, handler, version, expected }) => {
      const spy = jest.spyOn(service as any, handler).mockResolvedValue(undefined);

      await (service as any).processEvent(rpcEvent(topics, value));

      expect(spy).toHaveBeenCalledWith(expected);
      expect(mockPrisma.chainEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ processed: true }),
        }),
      );
      // The resolved version is persisted so retries decode identically.
      expect(rows[0]).toEqual(expect.objectContaining({ eventVersion: version }));
    },
  );

  it('counts, alerts and dead-letters unknown events instead of skipping them', async () => {
    await (service as any).processEvent(rpcEvent([TOPIC_XDR.RiskFeeApplied], VALUE_XDR.riskFee));
    await (service as any).processEvent(
      rpcEvent([TOPIC_XDR.RiskFeeApplied], VALUE_XDR.riskFee, 'evt-2'),
    );

    expect(service.getDecodingStats().unknownEvents).toEqual({ RiskFeeApplied: 2 });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Unknown contract event',
      expect.objectContaining({
        tags: expect.objectContaining({ eventName: 'RiskFeeApplied', reason: 'unknown_event' }),
      }),
    );
    expect(mockPrisma.chainEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          processed: false,
          attemptCount: MAX_HANDLER_ATTEMPTS,
          retryAt: null,
          handlerError: 'Unknown contract event: RiskFeeApplied',
        }),
      }),
    );
  });

  it('counts, alerts and dead-letters payloads that match no known version', async () => {
    const handler = jest.spyOn(service as any, 'handleStudentEnrolled');

    // A two-field tuple is not a valid student_enrolled payload.
    await (service as any).processEvent(
      rpcEvent([TOPIC_XDR.student_enrolled], VALUE_XDR.courseCompleted),
    );

    expect(handler).not.toHaveBeenCalled();
    expect(service.getDecodingStats().decodeFailures).toEqual({ student_enrolled: 1 });
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Contract event decoding failed',
      expect.objectContaining({
        tags: expect.objectContaining({ reason: 'decode_failure' }),
      }),
    );
    expect(mockPrisma.chainEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          processed: false,
          attemptCount: MAX_HANDLER_ATTEMPTS,
        }),
      }),
    );
  });
});
