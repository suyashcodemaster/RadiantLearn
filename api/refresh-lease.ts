import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { RefreshLeaseRequest, RefreshLeaseResponse } from '../shared/contracts';
import { signLease } from './_lib/lease';
import { handleCors, parseBody, requireAuth, sendJson } from './_lib/supabase';

const DEFAULT_LEASE_MINUTES = 14400; // 10 days

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendJson(res, 405, { error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' });
    return;
  }

  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;

    const body = parseBody(req) as Partial<RefreshLeaseRequest> | null;
    if (!body) {
      sendJson(res, 400, { error: 'Invalid JSON request body', code: 'INVALID_BODY' });
      return;
    }

    const leaseMinutes =
      typeof body.demoLeaseMinutes === 'number' && Number.isFinite(body.demoLeaseMinutes)
        ? Math.min(DEFAULT_LEASE_MINUTES, Math.max(1, Math.round(body.demoLeaseMinutes)))
        : DEFAULT_LEASE_MINUTES;

    const response: RefreshLeaseResponse = {
      lease: signLease(auth.userId, auth.deviceId, leaseMinutes),
      serverTime: new Date().toISOString(),
    };
    sendJson(res, 200, response);
  } catch (err) {
    console.error('Unhandled error in /api/refresh-lease:', err);
    sendJson(res, 500, { error: 'Internal Server Error', code: 'INTERNAL_ERROR' });
  }
}
