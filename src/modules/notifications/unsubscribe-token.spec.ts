import {
  generateUnsubscribeToken,
  TOKEN_TTL_MS,
  verifyUnsubscribeToken,
} from './unsubscribe-token';

const SECRET = 'test-secret-32-bytes-padding-xxx';
const USER_ID = 'user-abc123';
const TYPE = 'COURSE_APPROVED';

describe('generateUnsubscribeToken / verifyUnsubscribeToken', () => {
  // ─── round-trip ───────────────────────────────────────────────────────────

  it('round-trips a valid token', () => {
    const now = Date.now();
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET, now);
    const payload = verifyUnsubscribeToken(token, SECRET, now);

    expect(payload.userId).toBe(USER_ID);
    expect(payload.type).toBe(TYPE);
    expect(payload.expiresAt).toBe(now + TOKEN_TTL_MS);
  });

  it('round-trips a token containing a Stellar G-address as userId', () => {
    const stellarUserId = 'GBILLQXK6NRR6JQKQ6VQDWUAMF5YXOQY5A5NTTTCCF2ZLYXMVZ5VWCQ';
    const now = Date.now();
    const token = generateUnsubscribeToken(stellarUserId, TYPE, SECRET, now);
    const payload = verifyUnsubscribeToken(token, SECRET, now);

    expect(payload.userId).toBe(stellarUserId);
    expect(payload.type).toBe(TYPE);
  });

  it('produces a URL-safe base64 string (no +, /, or = padding)', () => {
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  // ─── expiry ───────────────────────────────────────────────────────────────

  it('rejects a token that has expired', () => {
    const issueTime = Date.now() - TOKEN_TTL_MS - 1000;
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET, issueTime);

    expect(() => verifyUnsubscribeToken(token, SECRET)).toThrow('expired');
  });

  it('accepts a token exactly at the expiry boundary', () => {
    const issueTime = Date.now();
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET, issueTime);
    // Verify at exactly the expiry instant (should not throw)
    expect(() =>
      verifyUnsubscribeToken(token, SECRET, issueTime + TOKEN_TTL_MS),
    ).not.toThrow();
  });

  it('rejects a token one millisecond past expiry', () => {
    const issueTime = Date.now();
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET, issueTime);

    expect(() =>
      verifyUnsubscribeToken(token, SECRET, issueTime + TOKEN_TTL_MS + 1),
    ).toThrow('expired');
  });

  // ─── tampering ────────────────────────────────────────────────────────────

  it('rejects a token signed with a different secret', () => {
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET);

    expect(() => verifyUnsubscribeToken(token, 'wrong-secret')).toThrow('invalid');
  });

  it('rejects a token with a flipped bit in the signature', () => {
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET);
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    // Flip the last character of the payload
    const tampered = Buffer.from(raw.slice(0, -1) + (raw.endsWith('a') ? 'b' : 'a')).toString('base64url');

    expect(() => verifyUnsubscribeToken(tampered, SECRET)).toThrow('invalid');
  });

  it('rejects a completely random string', () => {
    expect(() => verifyUnsubscribeToken('not-a-token', SECRET)).toThrow('invalid');
  });

  it('rejects an empty string', () => {
    expect(() => verifyUnsubscribeToken('', SECRET)).toThrow('invalid');
  });

  it('rejects a token with a different userId', () => {
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET);
    // Decode, change userId, re-encode without updating sig
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    const tampered = Buffer.from(raw.replace(USER_ID, 'other-user')).toString('base64url');

    expect(() => verifyUnsubscribeToken(tampered, SECRET)).toThrow('invalid');
  });

  it('rejects a token with a different notification type', () => {
    const token = generateUnsubscribeToken(USER_ID, TYPE, SECRET);
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    const tampered = Buffer.from(raw.replace(TYPE, 'PAYMENT_RECEIVED')).toString('base64url');

    expect(() => verifyUnsubscribeToken(tampered, SECRET)).toThrow('invalid');
  });

  // ─── two tokens for the same user/type are distinct ──────────────────────

  it('generates different tokens on successive calls due to different expiry timestamps', () => {
    const t1 = generateUnsubscribeToken(USER_ID, TYPE, SECRET, Date.now());
    const t2 = generateUnsubscribeToken(USER_ID, TYPE, SECRET, Date.now() + 1);

    expect(t1).not.toBe(t2);
  });
});
