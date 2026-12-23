import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  ContractEventDecodeError,
  KNOWN_CONTRACT_EVENTS,
  UnknownContractEventError,
  decodeContractEvent,
  decodeScVal,
  detectContractEventVersion,
  normalizeEventPayload,
} from './contract-event-decoders';

/**
 * Issue #597 — every contract event has a versioned decoder. Fixtures are
 * built as Soroban ScVals, serialized to base64 XDR (the form Stellar RPC
 * returns in `getEvents`) and parsed back, so each case runs the exact
 * XDR → native → normalized → typed path the poller uses.
 */
const studentAddress = Keypair.random().publicKey();
const instructorAddress = Keypair.random().publicKey();
const student = () => new Address(studentAddress).toScVal();
const str = (value: string) => xdr.ScVal.scvString(value);
const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });
const vec = (...values: xdr.ScVal[]) => xdr.ScVal.scvVec(values);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key] })),
  );

/** Round-trip through base64 XDR, then decode the way EventsService does. */
const fromXdr = (value: xdr.ScVal) =>
  normalizeEventPayload(decodeScVal(xdr.ScVal.fromXDR(value.toXDR('base64'), 'base64')));

const fixtures: Array<{
  event: string;
  version: number;
  value: xdr.ScVal;
  expected: unknown;
}> = [
  // course_registered
  {
    event: 'course_registered',
    version: 1,
    value: str('COURSE-1'),
    expected: { courseId: 'COURSE-1', instructorAddress: null, price: null },
  },
  {
    event: 'course_registered',
    version: 1,
    value: vec(str('COURSE-1'), new Address(instructorAddress).toScVal(), i128(25_000_000n)),
    expected: { courseId: 'COURSE-1', instructorAddress, price: '25000000' },
  },
  {
    event: 'course_registered',
    version: 2,
    value: struct({
      course_id: str('COURSE-1'),
      instructor: new Address(instructorAddress).toScVal(),
      price: i128(25_000_000n),
    }),
    expected: { courseId: 'COURSE-1', instructorAddress, price: '25000000' },
  },
  // course status events
  ...(['course_approved', 'course_paused', 'course_archived'] as const).flatMap((event) => [
    { event, version: 1, value: str('COURSE-1'), expected: { courseId: 'COURSE-1' } },
    {
      event,
      version: 2,
      value: struct({ course_id: str('COURSE-1'), version: xdr.ScVal.scvU32(2) }),
      expected: { courseId: 'COURSE-1' },
    },
  ]),
  // student_enrolled
  {
    event: 'student_enrolled',
    version: 1,
    value: vec(str('COURSE-1'), student(), i128(9_007_199_254_740_993n)),
    expected: {
      courseId: 'COURSE-1',
      studentAddress,
      amountPaid: '9007199254740993',
      platformFee: null,
      riskFee: null,
    },
  },
  {
    event: 'student_enrolled',
    version: 2,
    value: struct({
      course_id: str('COURSE-1'),
      student: student(),
      amount_paid: i128(100n),
      platform_fee: i128(10n),
      risk_fee: i128(2n),
    }),
    expected: {
      courseId: 'COURSE-1',
      studentAddress,
      amountPaid: '100',
      platformFee: '10',
      riskFee: '2',
    },
  },
  // course_completed
  {
    event: 'course_completed',
    version: 1,
    value: vec(str('COURSE-1'), student()),
    expected: { courseId: 'COURSE-1', studentAddress },
  },
  {
    event: 'course_completed',
    version: 2,
    value: struct({ course_id: str('COURSE-1'), student: student() }),
    expected: { courseId: 'COURSE-1', studentAddress },
  },
  // certificate_issued
  {
    event: 'certificate_issued',
    version: 1,
    value: vec(str('CERT-1'), student(), str('COURSE-1')),
    expected: { certificateId: 'CERT-1', studentAddress, courseId: 'COURSE-1' },
  },
  {
    event: 'certificate_issued',
    version: 2,
    value: struct({ certificate_id: str('CERT-1'), student: student(), course_id: str('COURSE-1') }),
    expected: { certificateId: 'CERT-1', studentAddress, courseId: 'COURSE-1' },
  },
  // certificate_revoked
  {
    event: 'certificate_revoked',
    version: 1,
    value: str('CERT-1'),
    expected: { certificateId: 'CERT-1', reason: null },
  },
  {
    event: 'certificate_revoked',
    version: 2,
    value: struct({ certificate_id: str('CERT-1'), reason: str('fraud') }),
    expected: { certificateId: 'CERT-1', reason: 'fraud' },
  },
];

describe('contract event decoders (Issue #597)', () => {
  it('has XDR fixtures for every known event and version', () => {
    for (const event of KNOWN_CONTRACT_EVENTS) {
      const versions = fixtures.filter((f) => f.event === event).map((f) => f.version);
      expect({ event, versions: [...new Set(versions)].sort() }).toEqual({
        event,
        versions: [1, 2],
      });
    }
  });

  it.each(fixtures)('decodes $event v$version from XDR', ({ event, version, value, expected }) => {
    const decoded = decodeContractEvent(event, fromXdr(value));

    expect(decoded).toEqual({ name: event, version, data: expected });
  });

  it('decodes a payload persisted on ChainEvent (JSON round-trip) the same way', () => {
    const payload = JSON.parse(
      JSON.stringify(fromXdr(vec(str('COURSE-1'), student(), i128(50n)))),
    );

    expect(decodeContractEvent('student_enrolled', payload).data).toEqual(
      expect.objectContaining({ courseId: 'COURSE-1', studentAddress, amountPaid: '50' }),
    );
  });

  it('accepts camelCase struct fields', () => {
    expect(
      decodeContractEvent('course_completed', { courseId: 'COURSE-1', studentAddress }).data,
    ).toEqual({ courseId: 'COURSE-1', studentAddress });
  });

  describe('version field', () => {
    it('uses an explicit version field over the inferred shape', () => {
      expect(detectContractEventVersion('course_paused', { course_id: 'C', version: '2' })).toBe(2);
      expect(detectContractEventVersion('course_paused', { course_id: 'C' })).toBe(2);
      expect(detectContractEventVersion('course_paused', 'C')).toBe(1);
      expect(detectContractEventVersion('course_completed', ['C', studentAddress])).toBe(1);
    });

    it('rejects an unsupported version', () => {
      const payload = fromXdr(struct({ course_id: str('COURSE-1'), version: xdr.ScVal.scvU32(3) }));

      expect(() => decodeContractEvent('course_approved', payload)).toThrow(
        /unsupported payload version 3/,
      );
    });

    it('rejects an invalid version value', () => {
      expect(() => decodeContractEvent('course_approved', { course_id: 'C', version: 'x' })).toThrow(
        ContractEventDecodeError,
      );
    });
  });

  describe('failures are reported, never skipped', () => {
    it('throws UnknownContractEventError for an event without a decoder', () => {
      expect(() => decodeContractEvent('risk_fee_rebated', 'C')).toThrow(UnknownContractEventError);
    });

    it.each([
      ['course_approved', null],
      ['course_approved', ''],
      ['student_enrolled', ['COURSE-1']],
      ['student_enrolled', 'COURSE-1'],
      ['course_completed', { course_id: 'COURSE-1' }],
      ['certificate_issued', { student: studentAddress }],
      ['certificate_revoked', ['CERT-1']],
    ])('throws ContractEventDecodeError for a malformed %s payload %j', (event, payload) => {
      expect(() => decodeContractEvent(event, payload)).toThrow(ContractEventDecodeError);
    });
  });
});
