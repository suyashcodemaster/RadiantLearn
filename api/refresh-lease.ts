import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { RefreshLeaseRequest, RefreshLeaseResponse } from '../shared/contracts';
import { signLease } from './_lib/lease';
import { handleCors, requireAuth, sendJson } from './_lib/supabase';

const DEFAULT_LEASE_MINUTES = 14400; // 10 days
const MIN_LEASE_MINUTES = 1;
const MAX_LEASE_MINUTES = 14400;

function parseBody(req: VercelRequest): Record<string, unknown> | null {
  if (req.body === undefined || req.body === null) {
    return {};
  }
  if (typeof req.body === 'string') {
    const trimmed = req.body.trim();
    if (!trimmed) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  return null;
}

function clampLeaseMinutes(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_LEASE_MINUTES;
  }
  return Math.min(MAX_LEASE_MINUTES, Math.max(MIN_LEASE_MINUTES, Math.round(raw)));
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (handleCors(req, res)) {
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendJson(res, 405, {
      error: 'Method Not Allowed',
      code: 'METHOD_NOT_ALLOWED',
    });
    return;
  }

  try {
    const auth = await requireAuth(req, res);
    if (!auth) {
      return;
    }

    const body = parseBody(req) as Partial<RefreshLeaseRequest> | null;
    if (!body) {
      sendJson(res, 400, {
        error: 'Invalid JSON request body',
        code: 'INVALID_BODY',
      });
      return;
    }

    const leaseMinutes = clampLeaseMinutes(body.demoLeaseMinutes);
    const lease = signLease(auth.userId, auth.deviceId, leaseMinutes);

    const response: RefreshLeaseResponse = {
      lease,
      serverTime: new Date().toISOString(),
    };

    sendJson(res, 200, response);
  } catch (err) {
    console.error('Unhandled error in /api/refresh-lease:', err);
    sendJson(res, 500, {
      error: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
    });
  }
}
