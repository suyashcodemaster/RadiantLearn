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
const CORS_HEADERS = 'Authorization, Content-Type, If-None-Match, x-device-id, x-claim-session';

const VALID_QUALITIES: ReadonlySet<QualityOption> = new Set([
  'audio',
  '360p',
  '480p',
  '720p',
  '1080p',
]);

const ERROR_MAP = {
  METHOD_NOT_ALLOWED: { status: 405, error: 'Method Not Allowed' },
  UNAUTHORIZED: { status: 401, error: 'Missing or invalid Authorization header' },
  AUTH_SERVICE_ERROR: { status: 502, error: 'Authentication service unavailable' },
  MISSING_DEVICE_ID: { status: 400, error: 'Missing or empty x-device-id header' },
  PROFILE_LOAD_FAILED: { status: 500, error: 'Failed to load user profile' },
  PROFILE_CREATE_FAILED: { status: 500, error: 'Failed to create user profile' },
  SUBSCRIPTION_EXPIRED: { status: 403, error: 'Subscription Expired' },
  SESSION_ACTIVE_ELSEWHERE: { status: 403, error: 'Session Active Elsewhere' },
  SESSION_UPDATE_FAILED: { status: 500, error: 'Failed to update active session' },
  INVALID_BODY: { status: 400, error: 'Invalid JSON request body' },
  INVALID_LECTURE_ID: { status: 400, error: 'lectureId is required' },
  INVALID_QUALITY: { status: 400, error: 'quality must be one of audio, 360p, 480p, 720p, 1080p' },
  LECTURES_LOAD_FAILED: { status: 500, error: 'Failed to load lectures' },
  LECTURE_LOAD_FAILED: { status: 500, error: 'Failed to load lecture' },
  LECTURE_NOT_FOUND: { status: 404, error: 'Lecture not found' },
  LECTURE_UNAVAILABLE: { status: 404, error: 'Lecture is not yet available' },
  VARIANT_NOT_FOUND: { status: 404, error: 'Requested quality is not available for this lecture' },
  INTERNAL_ERROR: { status: 500, error: 'Internal Server Error' },
} as const;

type ApiErrorCode = keyof typeof ERROR_MAP;

export class TtlCache<T> {
  private readonly store = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 128
  ) {}

  get(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      for (const [k, v] of this.store) {
        if (now >= v.expiresAt) this.store.delete(k);
      }
      if (this.store.size >= this.maxEntries) {
        const oldest = this.store.keys().next().value;
        if (oldest !== undefined) this.store.delete(oldest);
      }
    }
    this.store.set(key, { value, expiresAt: now + this.ttlMs });
  }
}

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
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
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

export function sendError(
  res: VercelResponse,
  code: ApiErrorCode,
  serverTime?: string,
  overrideMessage?: string
): void {
  const entry = ERROR_MAP[code];
  sendJson(res, entry.status, {
    error: overrideMessage ?? entry.error,
    code,
    ...(serverTime ? { serverTime } : {}),
  });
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

export function parseQuality(raw: unknown): QualityOption | null {
  return typeof raw === 'string' && VALID_QUALITIES.has(raw as QualityOption)
    ? (raw as QualityOption)
    : null;
}

export function normalizeVariants(raw: unknown): LectureVariant[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is LectureVariant => {
    if (typeof item !== 'object' || item === null) return false;
    const v = item as Record<string, unknown>;
    return (
      parseQuality(v.quality) !== null &&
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
    sendError(res, 'UNAUTHORIZED', serverTime);
    return null;
  }

  const admin = getAdminClient();
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError && typeof userError.status === 'number' && userError.status >= 500) {
    console.error('Supabase auth service error:', userError.message);
    sendError(res, 'AUTH_SERVICE_ERROR', serverTime);
    return null;
  }
  if (userError || !userData.user) {
    sendError(res, 'UNAUTHORIZED', serverTime, 'Invalid or expired access token');
    return null;
  }

  const deviceId = getHeader(req, 'x-device-id');
  if (!deviceId) {
    sendError(res, 'MISSING_DEVICE_ID', serverTime);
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
    sendError(res, 'PROFILE_LOAD_FAILED', serverTime);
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
      sendError(res, 'PROFILE_CREATE_FAILED', currentServerTime);
      return null;
    }

    ({ data: profile, error: profileError } = await fetchProfile());
    if (profileError) {
      console.error('Failed to refetch user profile:', profileError.message);
      sendError(res, 'PROFILE_LOAD_FAILED', currentServerTime);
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
    sendError(res, 'SUBSCRIPTION_EXPIRED', currentServerTime);
    return null;
  }

  const claimSession = getHeader(req, 'x-claim-session') === 'true';
  if (
    profile.active_device_id !== null &&
    profile.active_device_id !== deviceId &&
    !claimSession
  ) {
    sendError(res, 'SESSION_ACTIVE_ELSEWHERE', currentServerTime);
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
      sendError(res, 'SESSION_UPDATE_FAILED', currentServerTime);
      return null;
    }
    if (!updatedRow) {
      sendError(res, 'SESSION_ACTIVE_ELSEWHERE', currentServerTime);
      return null;
    }
  }

  return { userId: userData.user.id, deviceId };
}
