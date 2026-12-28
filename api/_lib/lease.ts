import crypto from 'crypto';
import type { OfflineLease } from '../../shared/contracts';

const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i;

function getLeaseSecret(): string {
  const secret = process.env.LEASE_HMAC_SECRET?.trim();
  if (!secret) {
    throw new Error('Missing required environment variable: LEASE_HMAC_SECRET');
  }
  return secret;
}

function buildCanonicalPayload(
  userId: string,
  deviceId: string,
  issuedAt: string,
  expiresAt: string
): string {
  return `${userId}|${deviceId}|${issuedAt}|${expiresAt}`;
}

function computeSignature(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

export function signLease(
  userId: string,
  deviceId: string,
  leaseMinutes: number
): OfflineLease {
  if (!userId.trim()) {
    throw new Error('userId must be a non-empty string');
  }
  if (!deviceId.trim()) {
    throw new Error('deviceId must be a non-empty string');
  }
  if (!Number.isFinite(leaseMinutes) || leaseMinutes <= 0) {
    throw new Error('leaseMinutes must be a positive finite number');
  }

  const nowMs = Date.now();
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + leaseMinutes * 60_000).toISOString();
  const payload = buildCanonicalPayload(userId, deviceId, issuedAt, expiresAt);
  const signature = computeSignature(payload, getLeaseSecret());

  return {
    userId,
    deviceId,
    issuedAt,
    expiresAt,
    signature,
  };
}

export function verifyLease(lease: OfflineLease): boolean {
  if (
    !lease ||
    typeof lease.userId !== 'string' ||
    typeof lease.deviceId !== 'string' ||
    typeof lease.issuedAt !== 'string' ||
    typeof lease.expiresAt !== 'string' ||
    typeof lease.signature !== 'string'
  ) {
    return false;
  }

  if (!HEX_SHA256_REGEX.test(lease.signature)) {
    return false;
  }

  const payload = buildCanonicalPayload(
    lease.userId,
    lease.deviceId,
    lease.issuedAt,
    lease.expiresAt
  );
  const expectedHex = computeSignature(payload, getLeaseSecret());
  const actualBuf = Buffer.from(lease.signature, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
