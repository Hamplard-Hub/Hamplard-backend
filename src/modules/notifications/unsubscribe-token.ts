/**
 * Unsubscribe token helpers (issue #481)
 *
 * A token is a URL-safe base64 encoding of:
 *   `<userId>:<type>:<expiresAtMs>:<hmac-sha256-hex>`
 *
 * The HMAC covers all three preceding fields and is keyed with
 * `UNSUBSCRIBE_SECRET` (a 32-byte hex value from the environment).
 *
 * Tokens expire after `TOKEN_TTL_MS` (30 days by default). Callers that
 * verify a token receive the parsed payload so they can update the
 * user's preference without an additional lookup.
 */

import { createHmac, timingSafeEqual } from 'crypto';

export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface UnsubscribePayload {
  userId: string;
  type: string;
  expiresAt: number;
}

/**
 * Generate a signed unsubscribe token scoped per user and notification type.
 */
export function generateUnsubscribeToken(
  userId: string,
  type: string,
  secret: string,
  now: number = Date.now(),
): string {
  const expiresAt = now + TOKEN_TTL_MS;
  const payload = `${userId}:${type}:${expiresAt}`;
  const sig = createHmac('sha256', secret).update(payload).digest('hex');
  const raw = `${payload}:${sig}`;
  return Buffer.from(raw).toString('base64url');
}

/**
 * Verify a signed unsubscribe token.
 *
 * Returns the parsed payload on success, or throws a descriptive Error
 * for callers to translate into the appropriate HTTP response.
 *
 * @throws {Error} with message `'invalid'` for a malformed or tampered token
 * @throws {Error} with message `'expired'` for a structurally valid but expired token
 */
export function verifyUnsubscribeToken(
  token: string,
  secret: string,
  now: number = Date.now(),
): UnsubscribePayload {
  let raw: string;
  try {
    raw = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    throw new Error('invalid');
  }

  // Format: userId:type:expiresAtMs:hmac
  // userId may contain colons if it is a Stellar G-address — we therefore
  // split from the right to separate the last two segments (expiresAt + sig).
  const lastColon = raw.lastIndexOf(':');
  if (lastColon === -1) throw new Error('invalid');
  const sig = raw.slice(lastColon + 1);
  const payloadPart = raw.slice(0, lastColon);

  // payloadPart: userId:type:expiresAtMs
  const secondLastColon = payloadPart.lastIndexOf(':');
  if (secondLastColon === -1) throw new Error('invalid');
  const expiresAtStr = payloadPart.slice(secondLastColon + 1);
  const userTypeStr = payloadPart.slice(0, secondLastColon);

  // userTypeStr: userId:type — split on the FIRST colon so a Stellar address
  // in userId is preserved intact.
  const firstColon = userTypeStr.indexOf(':');
  if (firstColon === -1) throw new Error('invalid');
  const userId = userTypeStr.slice(0, firstColon);
  const type = userTypeStr.slice(firstColon + 1);

  if (!userId || !type || !expiresAtStr) throw new Error('invalid');

  const expectedSig = createHmac('sha256', secret)
    .update(payloadPart)
    .digest('hex');

  // Constant-time comparison to prevent timing attacks.
  const sigBuf = Buffer.from(sig, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (
    sigBuf.length !== expectedBuf.length ||
    !timingSafeEqual(sigBuf, expectedBuf)
  ) {
    throw new Error('invalid');
  }

  const expiresAt = parseInt(expiresAtStr, 10);
  if (!Number.isFinite(expiresAt)) throw new Error('invalid');
  if (now > expiresAt) throw new Error('expired');

  return { userId, type, expiresAt };
}
