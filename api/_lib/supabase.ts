import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { LectureVariant, QualityOption } from '../../shared/contracts';

interface ProfileRow {
  id: string;
  subscription_status: string | null;
  subscription_expires_at: string | null;
  active_device_id: string | null;
}

interface AuthContext {
  userId: string;
  deviceId: string;
}

const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_HEADERS = 'Authorization, Content-Type, x-device-id, x-claim-session';

export const VALID_QUALITIES: ReadonlySet<QualityOption> = new Set([
  'audio',
  '360p',
  '480p',
  '720p',
  '1080p',
]);

let cachedAdminClient: SupabaseClient | null = null;

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function getHeader(req: VercelRequest, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || undefined;
}

export function handleCors(req: VercelRequest, res: VercelResponse): boolean {
  const origin = getHeader(req, 'origin');
  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const originAllowed = Boolean(origin && allowedOrigins.includes(origin));

  if (originAllowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (originAllowed || req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', CORS_METHODS);
    res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  }
  if (req.method === 'OPTIONS') {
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

export function parseBody(req: VercelRequest): Record<string, unknown> | null {
  if (req.body === undefined || req.body === null) return {};
  if (typeof req.body === 'string') {
    const trimmed = req.body.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : null;
}

export function normalizeVariants(raw: unknown): LectureVariant[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is LectureVariant => {
    if (typeof item !== 'object' || item === null) return false;
    const v = item as Record<string, unknown>;
    return (
      typeof v.quality === 'string' &&
      VALID_QUALITIES.has(v.quality as QualityOption) &&
      typeof v.r2Key === 'string' &&
      v.r2Key.trim().length > 0 &&
      typeof v.sizeBytes === 'number' &&
      Number.isFinite(v.sizeBytes) &&
      v.sizeBytes >= 0
    );
  });
}

export function getAdminClient(): SupabaseClient {
  if (!cachedAdminClient) {
    cachedAdminClient = createClient(
      getRequiredEnv('SUPABASE_URL'),
      getRequiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
  }
  return cachedAdminClient;
}

export async function requireAuth(
  req: VercelRequest,
  res: VercelResponse
): Promise<AuthContext | null> {
  const serverTime = new Date().toISOString();
  const authHeader = getHeader(req, 'authorization');
  const token = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() : undefined;
  if (!token) {
    sendJson(res, 401, { error: 'Missing or invalid Authorization header', code: 'UNAUTHORIZED', serverTime });
    return null;
  }

  const admin = getAdminClient();
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError && typeof userError.status === 'number' && userError.status >= 500) {
    console.error('Supabase auth service error:', userError.message);
    sendJson(res, 502, { error: 'Authentication service unavailable', code: 'AUTH_SERVICE_ERROR', serverTime });
    return null;
  }
  if (userError || !userData.user) {
    sendJson(res, 401, { error: 'Invalid or expired access token', code: 'UNAUTHORIZED', serverTime });
    return null;
  }

  const deviceId = getHeader(req, 'x-device-id');
  if (!deviceId) {
    sendJson(res, 400, { error: 'Missing or empty x-device-id header', code: 'MISSING_DEVICE_ID', serverTime });
    return null;
  }

  const fetchProfile = () =>
    admin
      .from('profiles')
      .select('id, subscription_status, subscription_expires_at, active_device_id')
      .eq('id', userData.user.id)
      .maybeSingle<ProfileRow>();

  let { data: profile, error: profileError } = await fetchProfile();
  if (profileError) {
    console.error('Failed to fetch user profile:', profileError.message);
    sendJson(res, 500, { error: 'Failed to load user profile', code: 'PROFILE_LOAD_FAILED', serverTime });
    return null;
  }

  const nowMs = Date.now();
  const currentServerTime = new Date(nowMs).toISOString();

  if (!profile && process.env.ALLOW_OPEN_SIGNUP?.trim() !== 'false') {
    const { error: insertError } = await admin.from('profiles').insert({
      id: userData.user.id,
      email: userData.user.email ?? '',
      subscription_status: 'active',
      subscription_expires_at: new Date(nowMs + 365 * 86_400_000).toISOString(),
      active_device_id: deviceId,
    });
    if (!insertError) {
      return { userId: userData.user.id, deviceId };
    }
    if (insertError.code !== '23505') {
      console.error('Failed to create user profile:', insertError.message);
      sendJson(res, 500, { error: 'Failed to create user profile', code: 'PROFILE_CREATE_FAILED', serverTime: currentServerTime });
      return null;
    }

    ({ data: profile, error: profileError } = await fetchProfile());
    if (profileError) {
      console.error('Failed to refetch user profile:', profileError.message);
      sendJson(res, 500, { error: 'Failed to load user profile', code: 'PROFILE_LOAD_FAILED', serverTime: currentServerTime });
      return null;
    }
  }

  const expiresAtMs = profile?.subscription_expires_at
    ? Date.parse(profile.subscription_expires_at)
    : Number.NaN;
  if (
    !profile ||
    profile.subscription_status !== 'active' ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= nowMs
  ) {
    sendJson(res, 403, { error: 'Subscription Expired', code: 'SUBSCRIPTION_EXPIRED', serverTime: currentServerTime });
    return null;
  }

  const claimSession = getHeader(req, 'x-claim-session') === 'true';
  if (
    profile.active_device_id !== null &&
    profile.active_device_id !== deviceId &&
    !claimSession
  ) {
    sendJson(res, 403, { error: 'Session Active Elsewhere', code: 'SESSION_ACTIVE_ELSEWHERE', serverTime: currentServerTime });
    return null;
  }

  if (profile.active_device_id !== deviceId) {
    let query = admin
      .from('profiles')
      .update({ active_device_id: deviceId })
      .eq('id', userData.user.id);
    if (profile.active_device_id === null && !claimSession) {
      query = query.is('active_device_id', null);
    }
    const { data: updatedRow, error: updateError } = await query
      .select('active_device_id')
      .maybeSingle<{ active_device_id: string | null }>();
    if (updateError) {
      console.error('Failed to update active_device_id:', updateError.message);
      sendJson(res, 500, { error: 'Failed to update active session', code: 'SESSION_UPDATE_FAILED', serverTime: currentServerTime });
      return null;
    }
    if (!updatedRow) {
      sendJson(res, 403, { error: 'Session Active Elsewhere', code: 'SESSION_ACTIVE_ELSEWHERE', serverTime: currentServerTime });
      return null;
    }
  }

  return { userId: userData.user.id, deviceId };
}
