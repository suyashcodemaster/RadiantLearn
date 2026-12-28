import crypto from 'crypto';
import type { OfflineLease } from '../../shared/contracts';

const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i;

function computeSignature(
  userId: string,
  deviceId: string,
  issuedAt: string,
  expiresAt: string
): string {
  const secret = process.env.LEASE_HMAC_SECRET?.trim();
  if (!secret) throw new Error('Missing required environment variable: LEASE_HMAC_SECRET');
  return crypto
    .createHmac('sha256', secret)
    .update(`${userId}|${deviceId}|${issuedAt}|${expiresAt}`, 'utf8')
    .digest('hex');
}

export function signLease(
  userId: string,
  deviceId: string,
  leaseMinutes: number
): OfflineLease {
  if (!userId.trim()) throw new Error('userId must be a non-empty string');
  if (!deviceId.trim()) throw new Error('deviceId must be a non-empty string');
  if (!Number.isFinite(leaseMinutes) || leaseMinutes <= 0) {
    throw new Error('leaseMinutes must be a positive finite number');
  }

  const nowMs = Date.now();
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + leaseMinutes * 60_000).toISOString();
  const signature = computeSignature(userId, deviceId, issuedAt, expiresAt);
  return { userId, deviceId, issuedAt, expiresAt, signature };
}

export function verifyLease(lease: OfflineLease): boolean {
  if (
    !lease ||
    typeof lease.userId !== 'string' ||
    typeof lease.deviceId !== 'string' ||
    typeof lease.issuedAt !== 'string' ||
    typeof lease.expiresAt !== 'string' ||
    typeof lease.signature !== 'string' ||
    !HEX_SHA256_REGEX.test(lease.signature)
  ) {
    return false;
  }

  const expectedHex = computeSignature(lease.userId, lease.deviceId, lease.issuedAt, lease.expiresAt);
  return crypto.timingSafeEqual(
    Buffer.from(lease.signature, 'hex'),
    Buffer.from(expectedHex, 'hex')
  );
}
