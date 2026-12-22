/**
 * Versioned decoders for Hamplard contract events (issue #597).
 *
 * The poller used to read event payloads by tuple position inside each
 * handler. Every time a contract event changed shape (e.g. `course_registered`
 * was enriched, `student_enrolled` gained fee fields) the handlers silently
 * read the wrong slot, and a payload that failed to decode was dropped.
 *
 * Each event now has one decoder that maps the *normalized* payload (the
 * output of `scValToNative`, with addresses / i128s turned into strings and
 * maps into plain objects — exactly what is stored on `ChainEvent.payload`)
 * to a typed object. A decoder knows every payload version the contract has
 * emitted:
 *
 *   - v1 — the original positional shape: a scalar id or a tuple (`Vec`).
 *   - v2 — a named struct (`Map` / `#[contracttype]`) whose fields may carry
 *          extra data. Field names are accepted in snake_case or camelCase.
 *
 * A struct payload may carry an explicit `version` (or `v`) field; when it
 * does, that version is used. Otherwise the version is inferred from the
 * payload shape. An unsupported version or a payload that does not match
 * any known shape throws {@link ContractEventDecodeError} — callers must
 * surface it, never skip it.
 */

import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';

/** Convert an RPC topic / value ScVal to its native JS form. */
export function decodeScVal(value: unknown): any {
  return value instanceof xdr.ScVal ? scValToNative(value) : value;
}

/**
 * Make a native payload JSON-safe: addresses and i128/u64 values become
 * strings and `Map`s become plain objects. This is the shape persisted on
 * `ChainEvent.payload` and the input every decoder below receives.
 */
export function normalizeEventPayload(value: any): any {
  if (value instanceof Address) return value.toString();
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((item) => normalizeEventPayload(item));
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, item]) => [
        normalizeEventPayload(key),
        normalizeEventPayload(item),
      ]),
    );
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeEventPayload(item)]),
    );
  }
  return value;
}

export class ContractEventDecodeError extends Error {
  constructor(
    readonly eventName: string,
    message: string,
  ) {
    super(`Cannot decode "${eventName}" event: ${message}`);
    this.name = 'ContractEventDecodeError';
  }
}

export class UnknownContractEventError extends Error {
  constructor(readonly eventName: string) {
    super(`Unknown contract event "${eventName}"`);
    this.name = 'UnknownContractEventError';
  }
}

export interface DecodedContractEvent<T = unknown> {
  name: ContractEventName;
  /** Payload version the event was decoded as. */
  version: number;
  data: T;
}

export interface CourseIdEvent {
  courseId: string;
}

export interface CourseRegisteredEvent extends CourseIdEvent {
  instructorAddress: string | null;
  /** Course price in the contract's smallest unit, as a decimal string. */
  price: string | null;
}

export interface StudentEnrolledEvent extends CourseIdEvent {
  studentAddress: string;
  amountPaid: string | null;
  platformFee: string | null;
  /** Risk fee charged on the enrollment (`RiskFeeApplied`), when reported. */
  riskFee: string | null;
}

export interface CourseCompletedEvent extends CourseIdEvent {
  studentAddress: string;
}

export interface CertificateIssuedEvent {
  certificateId: string;
  studentAddress: string | null;
  courseId: string | null;
}

export interface CertificateRevokedEvent {
  certificateId: string;
  reason: string | null;
}

export interface ContractEventDataMap {
  course_registered: CourseRegisteredEvent;
  course_approved: CourseIdEvent;
  course_paused: CourseIdEvent;
  course_archived: CourseIdEvent;
  student_enrolled: StudentEnrolledEvent;
  course_completed: CourseCompletedEvent;
  certificate_issued: CertificateIssuedEvent;
  certificate_revoked: CertificateRevokedEvent;
}

export type ContractEventName = keyof ContractEventDataMap;

/** Latest payload version understood by the decoders. */
export const LATEST_CONTRACT_EVENT_VERSION = 2;

type VersionDecoder<T> = (payload: unknown, eventName: string) => T;

interface ContractEventDecoder<T> {
  /** Decoder for each supported payload version. */
  versions: Record<number, VersionDecoder<T>>;
}

// ------------------------------------------------------------
// Field helpers
// ------------------------------------------------------------

type Struct = Record<string, unknown>;

function isStruct(value: unknown): value is Struct {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number';
}

function toCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** First present field among `keys`, matched in snake_case or camelCase. */
function field(struct: Struct, keys: string[]): unknown {
  for (const key of keys) {
    for (const candidate of [key, toCamel(key)]) {
      if (struct[candidate] !== undefined && struct[candidate] !== null) {
        return struct[candidate];
      }
    }
  }
  return undefined;
}

function requiredString(value: unknown, eventName: string, label: string): string {
  if (isScalar(value) && String(value).length > 0) return String(value);
  throw new ContractEventDecodeError(eventName, `missing or invalid ${label}`);
}

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (isScalar(value) || typeof value === 'bigint') return String(value);
  return null;
}

function tuple(payload: unknown, eventName: string, minLength: number): unknown[] {
  if (!Array.isArray(payload) || payload.length < minLength) {
    throw new ContractEventDecodeError(
      eventName,
      `expected a tuple with at least ${minLength} item(s)`,
    );
  }
  return payload;
}

function struct(payload: unknown, eventName: string): Struct {
  if (!isStruct(payload)) {
    throw new ContractEventDecodeError(eventName, 'expected a struct payload');
  }
  return payload;
}

// ------------------------------------------------------------
// Decoders
// ------------------------------------------------------------

const COURSE_ID = ['course_id', 'course'];
const STUDENT = ['student_address', 'student'];
const CERTIFICATE_ID = ['certificate_id', 'cert_id', 'certificate'];

/** Events whose v1 payload is a bare course id. */
const courseIdDecoder: ContractEventDecoder<CourseIdEvent> = {
  versions: {
    1: (payload, name) => ({ courseId: requiredString(payload, name, 'course id') }),
    2: (payload, name) => ({
      courseId: requiredString(field(struct(payload, name), COURSE_ID), name, 'course id'),
    }),
  },
};

const DECODERS: { [K in ContractEventName]: ContractEventDecoder<ContractEventDataMap[K]> } = {
  course_registered: {
    versions: {
      // v1: course_id. Some deployments emitted (course_id, instructor, price).
      1: (payload, name) => {
        if (Array.isArray(payload)) {
          const [courseId, instructor, price] = tuple(payload, name, 1);
          return {
            courseId: requiredString(courseId, name, 'course id'),
            instructorAddress: optionalString(instructor),
            price: optionalString(price),
          };
        }
        return {
          courseId: requiredString(payload, name, 'course id'),
          instructorAddress: null,
          price: null,
        };
      },
      // v2: enriched struct { course_id, instructor, price, ... }.
      2: (payload, name) => {
        const s = struct(payload, name);
        return {
          courseId: requiredString(field(s, COURSE_ID), name, 'course id'),
          instructorAddress: optionalString(field(s, ['instructor_address', 'instructor'])),
          price: optionalString(field(s, ['price'])),
        };
      },
    },
  },
  course_approved: courseIdDecoder,
  course_paused: courseIdDecoder,
  course_archived: courseIdDecoder,
  student_enrolled: {
    versions: {
      // v1: (course_id, student_address, amount_paid)
      1: (payload, name) => {
        const [courseId, student, amountPaid] = tuple(payload, name, 2);
        return {
          courseId: requiredString(courseId, name, 'course id'),
          studentAddress: requiredString(student, name, 'student address'),
          amountPaid: optionalString(amountPaid),
          platformFee: null,
          riskFee: null,
        };
      },
      // v2: struct with fee breakdown (adds platform_fee / risk_fee).
      2: (payload, name) => {
        const s = struct(payload, name);
        return {
          courseId: requiredString(field(s, COURSE_ID), name, 'course id'),
          studentAddress: requiredString(field(s, STUDENT), name, 'student address'),
          amountPaid: optionalString(field(s, ['amount_paid', 'amount'])),
          platformFee: optionalString(field(s, ['platform_fee'])),
          riskFee: optionalString(field(s, ['risk_fee'])),
        };
      },
    },
  },
  course_completed: {
    versions: {
      // v1: (course_id, student_address)
      1: (payload, name) => {
        const [courseId, student] = tuple(payload, name, 2);
        return {
          courseId: requiredString(courseId, name, 'course id'),
          studentAddress: requiredString(student, name, 'student address'),
        };
      },
      2: (payload, name) => {
        const s = struct(payload, name);
        return {
          courseId: requiredString(field(s, COURSE_ID), name, 'course id'),
          studentAddress: requiredString(field(s, STUDENT), name, 'student address'),
        };
      },
    },
  },
  certificate_issued: {
    versions: {
      // v1: (certificate_id, student_address, course_id) or a bare certificate id
      1: (payload, name) => {
        if (!Array.isArray(payload)) {
          return {
            certificateId: requiredString(payload, name, 'certificate id'),
            studentAddress: null,
            courseId: null,
          };
        }
        const [certificateId, student, courseId] = tuple(payload, name, 1);
        return {
          certificateId: requiredString(certificateId, name, 'certificate id'),
          studentAddress: optionalString(student),
          courseId: optionalString(courseId),
        };
      },
      2: (payload, name) => {
        const s = struct(payload, name);
        return {
          certificateId: requiredString(field(s, CERTIFICATE_ID), name, 'certificate id'),
          studentAddress: optionalString(field(s, STUDENT)),
          courseId: optionalString(field(s, COURSE_ID)),
        };
      },
    },
  },
  certificate_revoked: {
    versions: {
      1: (payload, name) => ({
        certificateId: requiredString(payload, name, 'certificate id'),
        reason: null,
      }),
      2: (payload, name) => {
        const s = struct(payload, name);
        return {
          certificateId: requiredString(field(s, CERTIFICATE_ID), name, 'certificate id'),
          reason: optionalString(field(s, ['reason'])),
        };
      },
    },
  },
};

export const KNOWN_CONTRACT_EVENTS = Object.keys(DECODERS) as ContractEventName[];

export function isKnownContractEvent(name: string): name is ContractEventName {
  return Object.prototype.hasOwnProperty.call(DECODERS, name);
}

/**
 * Payload version: an explicit `version` / `v` field on a struct payload wins;
 * otherwise a struct is v2 and a scalar or tuple is v1.
 */
export function detectContractEventVersion(eventName: string, payload: unknown): number {
  if (isStruct(payload)) {
    const explicit = field(payload, ['version', 'v']);
    if (explicit !== undefined) {
      const version = Number(explicit);
      if (!Number.isInteger(version) || version < 1) {
        throw new ContractEventDecodeError(eventName, `invalid version field "${String(explicit)}"`);
      }
      return version;
    }
    return 2;
  }
  return 1;
}

/**
 * Decode a normalized contract event payload.
 *
 * @throws UnknownContractEventError for an event name with no decoder.
 * @throws ContractEventDecodeError for an unsupported version or a payload
 *         that does not match the version's shape.
 */
export function decodeContractEvent<K extends ContractEventName>(
  eventName: K,
  payload: unknown,
): DecodedContractEvent<ContractEventDataMap[K]>;
export function decodeContractEvent(eventName: string, payload: unknown): DecodedContractEvent;
export function decodeContractEvent(eventName: string, payload: unknown): DecodedContractEvent {
  if (!isKnownContractEvent(eventName)) {
    throw new UnknownContractEventError(eventName);
  }
  if (payload === null || payload === undefined) {
    throw new ContractEventDecodeError(eventName, 'payload is empty or failed XDR decoding');
  }

  const version = detectContractEventVersion(eventName, payload);
  const decoder = DECODERS[eventName] as ContractEventDecoder<unknown>;
  const decodeVersion = decoder.versions[version];
  if (!decodeVersion) {
    throw new ContractEventDecodeError(
      eventName,
      `unsupported payload version ${version} (supported: ${Object.keys(decoder.versions).join(', ')})`,
    );
  }

  return { name: eventName, version, data: decodeVersion(payload, eventName) };
}
