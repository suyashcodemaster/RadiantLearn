import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { VercelRequest, VercelResponse } from '@vercel/node';

interface ProfileRow {
  id: string;
  subscription_status: string | null;
  subscription_expires_at: string | null;
  active_device_id: string | null;
}

export interface AuthContext {
  userId: string;
  email: string | null;
  deviceId: string;
  serverTime: string;
}

const CORS_ALLOW_METHODS = 'GET, POST, OPTIONS';
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, x-device-id, x-claim-session';

let cachedAdminClient: SupabaseClient | null = null;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getHeader(req: VercelRequest, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    const first = raw[0]?.trim();
    return first && first.length > 0 ? first : undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function getAllowedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS;
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export function handleCors(req: VercelRequest, res: VercelResponse): boolean {
  const origin = getHeader(req, 'origin');
  const allowedOrigins = getAllowedOrigins();

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
    res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
  }

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
    res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
    res.setHeader('Access-Control-Max-Age', '86400');
    res.status(204).end();
    return true;
  }

  return false;
}

export function sendJson<T extends object>(
  res: VercelResponse,
  status: number,
  body: T & { serverTime?: string }
): void {
  const payload =
    typeof body.serverTime === 'string' && body.serverTime.length > 0
      ? body
      : { ...body, serverTime: new Date().toISOString() };
  res.status(status).json(payload);
}

export function getAdminClient(): SupabaseClient {
  if (!cachedAdminClient) {
    const supabaseUrl = getRequiredEnv('SUPABASE_URL');
    const serviceRoleKey = getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');
    cachedAdminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return cachedAdminClient;
}

export async function requireAuth(
  req: VercelRequest,
  res: VercelResponse
): Promise<AuthContext | null> {
  const serverTime = new Date().toISOString();
  const authHeader = getHeader(req, 'authorization');
  const match = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
  const token = match?.[1]?.trim();

  if (!token) {
    sendJson(res, 401, {
      error: 'Missing or invalid Authorization header',
      code: 'UNAUTHORIZED',
      serverTime,
    });
    return null;
  }

  const admin = getAdminClient();
  const { data: userData, error: userError } = await admin.auth.getUser(token);

  if (userError) {
    if (typeof userError.status === 'number' && userError.status >= 500) {
      console.error('Supabase auth service error:', userError.message);
      sendJson(res, 502, {
        error: 'Authentication service unavailable',
        code: 'AUTH_SERVICE_ERROR',
        serverTime,
      });
      return null;
    }
    sendJson(res, 401, {
      error: 'Invalid or expired access token',
      code: 'UNAUTHORIZED',
      serverTime,
    });
    return null;
  }

  const user = userData.user;
  if (!user) {
    sendJson(res, 401, {
      error: 'Invalid or expired access token',
      code: 'UNAUTHORIZED',
      serverTime,
    });
    return null;
  }

  const deviceId = getHeader(req, 'x-device-id');
  if (!deviceId) {
    sendJson(res, 400, {
      error: 'Missing or empty x-device-id header',
      code: 'MISSING_DEVICE_ID',
      serverTime,
    });
    return null;
  }

  const { data: profile, error: profileError } = await admin
    .from('profiles')
    .select('id, subscription_status, subscription_expires_at, active_device_id')
    .eq('id', user.id)
    .maybeSingle<ProfileRow>();

  if (profileError) {
    console.error('Failed to fetch user profile:', profileError.message);
    sendJson(res, 500, {
      error: 'Failed to load user profile',
      code: 'PROFILE_LOAD_FAILED',
      serverTime,
    });
    return null;
  }

  const nowMs = Date.now();
  const currentServerTime = new Date(nowMs).toISOString();
  const expiresAtMs = profile?.subscription_expires_at
    ? Date.parse(profile.subscription_expires_at)
    : Number.NaN;

  if (
    !profile ||
    profile.subscription_status !== 'active' ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= nowMs
  ) {
    sendJson(res, 403, {
      error: 'Subscription Expired',
      code: 'SUBSCRIPTION_EXPIRED',
      serverTime: currentServerTime,
    });
    return null;
  }

  const claimSession = getHeader(req, 'x-claim-session') === 'true';

  if (
    profile.active_device_id !== null &&
    profile.active_device_id !== deviceId &&
    !claimSession
  ) {
    sendJson(res, 403, {
      error: 'Session Active Elsewhere',
      code: 'SESSION_ACTIVE_ELSEWHERE',
      serverTime: currentServerTime,
    });
    return null;
  }

  if (profile.active_device_id !== deviceId) {
    const updateQuery = admin
      .from('profiles')
      .update({ active_device_id: deviceId })
      .eq('id', user.id);

    const { data: updatedRow, error: updateError } =
      profile.active_device_id === null && !claimSession
        ? await updateQuery
            .is('active_device_id', null)
            .select('active_device_id')
            .maybeSingle<{ active_device_id: string | null }>()
        : await updateQuery
            .select('active_device_id')
            .maybeSingle<{ active_device_id: string | null }>();

    if (updateError) {
      console.error('Failed to update active_device_id:', updateError.message);
      sendJson(res, 500, {
        error: 'Failed to update active session',
        code: 'SESSION_UPDATE_FAILED',
        serverTime: currentServerTime,
      });
      return null;
    }

    if (!updatedRow) {
      sendJson(res, 403, {
        error: 'Session Active Elsewhere',
        code: 'SESSION_ACTIVE_ELSEWHERE',
        serverTime: currentServerTime,
      });
      return null;
    }
  }

  return {
    userId: user.id,
    email: user.email ?? null,
    deviceId,
    serverTime: currentServerTime,
  };
}
