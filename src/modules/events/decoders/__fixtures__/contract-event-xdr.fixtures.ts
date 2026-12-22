/**
 * Base64 XDR fixtures for contract events (Issue #597).
 *
 * These are the raw `topic[]` / `value` ScVals exactly as Soroban RPC returns
 * them in `getEvents` (base64-encoded XDR). They were encoded independently of
 * @stellar/stellar-sdk so the decoder tests exercise the real wire format.
 *
 * Addresses are ed25519 accounts with public keys 0x01..0x20 (student) and
 * 0x21..0x40 (instructor).
 */

export const FIXTURE_STUDENT = 'GAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSABOV';
export const FIXTURE_INSTRUCTOR = 'GAQSEIZEEUTCOKBJFIVSYLJOF4YDCMRTGQ2TMNZYHE5DWPB5HY7UAIOK';

export const TOPIC_XDR = {
  course_registered: 'AAAADwAAABFjb3Vyc2VfcmVnaXN0ZXJlZAAAAA==',
  course_approved: 'AAAADwAAAA9jb3Vyc2VfYXBwcm92ZWQA',
  course_paused: 'AAAADwAAAA1jb3Vyc2VfcGF1c2VkAAAA',
  course_archived: 'AAAADwAAAA9jb3Vyc2VfYXJjaGl2ZWQA',
  student_enrolled: 'AAAADwAAABBzdHVkZW50X2Vucm9sbGVk',
  course_completed: 'AAAADwAAABBjb3Vyc2VfY29tcGxldGVk',
  certificate_issued: 'AAAADwAAABJjZXJ0aWZpY2F0ZV9pc3N1ZWQAAA==',
  certificate_revoked: 'AAAADwAAABNjZXJ0aWZpY2F0ZV9yZXZva2VkAA==',
  /** An event no decoder is registered for. */
  RiskFeeApplied: 'AAAADwAAAA5SaXNrRmVlQXBwbGllZAAA',
  /** symbol("v2") — explicit version marker in the second topic. */
  v2: 'AAAADwAAAAJ2MgAA',
} as const;

export const VALUE_XDR = {
  /** string("COURSE-1") */
  courseId: 'AAAADgAAAAhDT1VSU0UtMQ==',
  /** string("CERT-1") */
  certificateId: 'AAAADgAAAAZDRVJULTEAAA==',
  /** vec[string("COURSE-1"), address(instructor), i128(25000000)] */
  courseRegisteredV2:
    'AAAAEAAAAAEAAAADAAAADgAAAAhDT1VSU0UtMQAAABIAAAAAAAAAACEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj9AAAAACgAAAAAAAAAAAAAAAAF9eEA=',
  /** map{course_id: "COURSE-1", instructor: address, price: i128(25000000), version: u32(2)} */
  courseRegisteredV2Map:
    'AAAAEQAAAAEAAAAEAAAADwAAAAljb3Vyc2VfaWQAAAAAAAAOAAAACENPVVJTRS0xAAAADwAAAAppbnN0cnVjdG9yAAAAAAASAAAAAAAAAAAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4/QAAAAA8AAAAFcHJpY2UAAAAAAAAKAAAAAAAAAAAAAAAAAX14QAAAAA8AAAAHdmVyc2lvbgAAAAADAAAAAg==',
  /** vec[string("COURSE-1"), address(student), i128(9007199254740993)] */
  studentEnrolled:
    'AAAAEAAAAAEAAAADAAAADgAAAAhDT1VSU0UtMQAAABIAAAAAAAAAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gAAAACgAAAAAAAAAAACAAAAAAAAE=',
  /** vec[string("COURSE-1"), address(student)] — also a truncated student_enrolled */
  courseCompleted:
    'AAAAEAAAAAEAAAACAAAADgAAAAhDT1VSU0UtMQAAABIAAAAAAAAAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8g',
  /** vec[string("CERT-1"), address(student), string("COURSE-1")] */
  certificateIssued:
    'AAAAEAAAAAEAAAADAAAADgAAAAZDRVJULTEAAAAAABIAAAAAAAAAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gAAAADgAAAAhDT1VSU0UtMQ==',
  /** vec[string("COURSE-1"), address(student), i128(150)] */
  riskFee:
    'AAAAEAAAAAEAAAADAAAADgAAAAhDT1VSU0UtMQAAABIAAAAAAAAAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gAAAACgAAAAAAAAAAAAAAAAAAAJY=',
} as const;
