/**
 * Versioned decoders for Hamplard contract events (Issue #597).
 *
 * Every event the poller understands is described once here: its name and
 * the field layout of each payload version the contract has ever emitted.
 * Decoding is driven by these specs instead of ad-hoc positional reads inside
 * each handler, so a contract upgrade that changes an event's shape only
 * needs a new version entry (plus an XDR fixture test).
 *
 * Payloads arrive already converted from ScVal to plain JS values (see
 * `normalizePayload` in EventsService):
 *   - a scalar           → single-field payload, e.g. `course_id`
 *   - an array (scvVec)  → positional tuple
 *   - an object (scvMap) → named fields, optionally carrying `version`
 *
 * Version resolution, in order:
 *   1. an explicit version passed by the caller (event topic `v<N>` or the
 *      version persisted on the ChainEvent row),
 *   2. a `version` / `v` field on a map payload,
 *   3. shape detection: the newest version whose layout fits the payload.
 */

export type ContractFieldType = 'string' | 'address' | 'amount';

export interface ContractFieldSpec {
  /** camelCase name of the decoded field. */
  name: string;
  type: ContractFieldType;
  /** Optional fields may be missing from map payloads. */
  optional?: boolean;
}

export interface ContractEventVersionSpec {
  version: number;
  fields: ContractFieldSpec[];
}

export interface ContractEventSpec {
  name: string;
  versions: ContractEventVersionSpec[];
}

export interface DecodedContractEvent<T = Record<string, string | null>> {
  name: string;
  version: number;
  data: T;
}

export interface CourseIdEvent {
  courseId: string;
}

export interface CourseRegisteredEvent extends CourseIdEvent {
  instructor: string | null;
  price: string | null;
}

export interface StudentEnrolledEvent extends CourseIdEvent {
  student: string;
  amountPaid: string;
}

export interface CourseCompletedEvent extends CourseIdEvent {
  student: string;
}

export interface CertificateIssuedEvent {
  certificateId: string;
  student: string;
  courseId: string;
}

export interface CertificateRevokedEvent {
  certificateId: string;
}

/** Thrown when no decoder is registered for an event name. */
export class UnknownContractEventError extends Error {
  constructor(readonly eventName: string) {
    super(`Unknown contract event: ${eventName}`);
    this.name = 'UnknownContractEventError';
  }
}

/** Thrown when a known event's payload does not match any of its versions. */
export class ContractEventDecodeError extends Error {
  constructor(
    readonly eventName: string,
    reason: string,
    readonly version: number | null = null,
  ) {
    super(
      `Cannot decode ${eventName}${version !== null ? ` v${version}` : ''}: ${reason}`,
    );
    this.name = 'ContractEventDecodeError';
  }
}

const courseIdOnly: ContractFieldSpec[] = [{ name: 'courseId', type: 'string' }];

/**
 * Registry of every contract event and its payload versions. Keep versions
 * in ascending order; never edit a released version — add a new one.
 */
export const CONTRACT_EVENT_SPECS: ContractEventSpec[] = [
  {
    name: 'course_registered',
    versions: [
      { version: 1, fields: courseIdOnly },
      // Enriched event: (course_id, instructor, price)
      {
        version: 2,
        fields: [
          { name: 'courseId', type: 'string' },
          { name: 'instructor', type: 'address' },
          { name: 'price', type: 'amount' },
        ],
      },
    ],
  },
  { name: 'course_approved', versions: [{ version: 1, fields: courseIdOnly }] },
  { name: 'course_paused', versions: [{ version: 1, fields: courseIdOnly }] },
  { name: 'course_archived', versions: [{ version: 1, fields: courseIdOnly }] },
  {
    name: 'student_enrolled',
    versions: [
      {
        version: 1,
        fields: [
          { name: 'courseId', type: 'string' },
          { name: 'student', type: 'address' },
          { name: 'amountPaid', type: 'amount' },
        ],
      },
    ],
  },
  {
    name: 'course_completed',
    versions: [
      {
        version: 1,
        fields: [
          { name: 'courseId', type: 'string' },
          { name: 'student', type: 'address' },
        ],
      },
    ],
  },
  {
    name: 'certificate_issued',
    versions: [
      {
        version: 1,
        fields: [
          { name: 'certificateId', type: 'string' },
          { name: 'student', type: 'address' },
          { name: 'courseId', type: 'string' },
        ],
      },
    ],
  },
  {
    name: 'certificate_revoked',
    versions: [{ version: 1, fields: [{ name: 'certificateId', type: 'string' }] }],
  },
];

const SPECS_BY_NAME = new Map(CONTRACT_EVENT_SPECS.map((spec) => [spec.name, spec]));

export function isKnownContractEvent(eventName: string): boolean {
  return SPECS_BY_NAME.has(eventName);
}

/**
 * Parse an explicit version marker such as `2`, `'2'`, `'v2'` or `'V2'`.
 * Returns null when the value is not a version marker.
 */
export function parseEventVersion(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'bigint' && value > 0n) return Number(value);
  if (typeof value === 'string') {
    const match = /^v?(\d+)$/i.exec(value.trim());
    if (match) {
      const parsed = Number(match[1]);
      return parsed > 0 ? parsed : null;
    }
  }
  return null;
}

/** Decode a normalized payload using the registered spec for `eventName`. */
export function decodeContractEvent<T = Record<string, string | null>>(
  eventName: string,
  payload: unknown,
  explicitVersion?: number | null,
): DecodedContractEvent<T> {
  const spec = SPECS_BY_NAME.get(eventName);
  if (!spec) throw new UnknownContractEventError(eventName);

  const isMap = isPlainObject(payload);
  const payloadVersion = isMap
    ? parseEventVersion((payload as Record<string, unknown>).version ?? (payload as Record<string, unknown>).v)
    : null;
  const requested = explicitVersion ?? payloadVersion;

  if (requested !== null && requested !== undefined) {
    const versionSpec = spec.versions.find((v) => v.version === requested);
    if (!versionSpec) {
      throw new ContractEventDecodeError(eventName, 'unsupported event version', requested);
    }
    return {
      name: eventName,
      version: versionSpec.version,
      data: decodeWithVersion(eventName, versionSpec, payload) as T,
    };
  }

  // No explicit version: try the newest layout first so enriched events are
  // not truncated to an older shape.
  let lastError: Error | null = null;
  for (const versionSpec of [...spec.versions].sort((a, b) => b.version - a.version)) {
    try {
      return {
        name: eventName,
        version: versionSpec.version,
        data: decodeWithVersion(eventName, versionSpec, payload) as T,
      };
    } catch (error) {
      lastError = error as Error;
    }
  }
  throw lastError instanceof ContractEventDecodeError
    ? new ContractEventDecodeError(eventName, 'payload matches no known version')
    : lastError ?? new ContractEventDecodeError(eventName, 'no versions registered');
}

function decodeWithVersion(
  eventName: string,
  versionSpec: ContractEventVersionSpec,
  payload: unknown,
): Record<string, string | null> {
  const { fields, version } = versionSpec;
  const result: Record<string, string | null> = {};

  if (isPlainObject(payload)) {
    const map = payload as Record<string, unknown>;
    for (const field of fields) {
      const raw = map[field.name] ?? map[toSnakeCase(field.name)];
      result[field.name] = coerceField(eventName, version, field, raw);
    }
    return result;
  }

  const values = Array.isArray(payload) ? payload : [payload];
  if (values.length !== fields.length) {
    throw new ContractEventDecodeError(
      eventName,
      `expected ${fields.length} field(s), got ${values.length}`,
      version,
    );
  }
  fields.forEach((field, index) => {
    result[field.name] = coerceField(eventName, version, field, values[index]);
  });
  return result;
}

function coerceField(
  eventName: string,
  version: number,
  field: ContractFieldSpec,
  raw: unknown,
): string | null {
  if (raw === undefined || raw === null || raw === '') {
    if (field.optional) return null;
    throw new ContractEventDecodeError(eventName, `missing field "${field.name}"`, version);
  }

  switch (field.type) {
    case 'string':
      if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'bigint') {
        throw new ContractEventDecodeError(eventName, `field "${field.name}" is not a string`, version);
      }
      return String(raw);
    case 'address':
      // ScVal addresses are already rendered as strkeys by normalizePayload;
      // anything that is not a string means the tuple layout shifted.
      if (typeof raw !== 'string') {
        throw new ContractEventDecodeError(eventName, `field "${field.name}" is not an address`, version);
      }
      return raw;
    case 'amount': {
      const value = String(raw);
      if (!/^-?\d+$/.test(value)) {
        throw new ContractEventDecodeError(eventName, `field "${field.name}" is not an integer amount`, version);
      }
      return value;
    }
  }
}

function isPlainObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toSnakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}
