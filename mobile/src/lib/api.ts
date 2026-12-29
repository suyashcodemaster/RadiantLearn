import type {
  Lecture,
  RefreshLeaseRequest,
  RefreshLeaseResponse,
  SignUrlRequest,
  SignUrlResponse,
} from '../../../shared/contracts';
import { API_BASE_URL } from '../config';
import { logDebug } from './debugLog';
import { saveLastVerifiedServerTime } from './storage';
import { getOrCreateDeviceId, supabase } from './supabase';

const REQUEST_TIMEOUT_MS = 15_000;
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

let lecturesEtag: string | null = null;
let cachedLecturesRes: { lectures: Lecture[]; serverTime: string } | null = null;

export class ApiError extends Error {
  status: number;
  code?: string;
  serverTime?: string;

  constructor(status: number, code?: string, serverTime?: string, message?: string) {
    super(message ?? `API request failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.serverTime = serverTime;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

interface ErrorPayload {
  error?: string;
  message?: string;
  code?: string;
  serverTime?: string;
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function apiFetch<T>(
  path: string,
  opts: { method: 'GET' | 'POST'; body?: unknown; claimSession?: boolean; ifNoneMatch?: string },
): Promise<{ status: number; data: T | null; etag: string | null }> {
  if (!API_BASE_URL) {
    logDebug('error', 'API', `${opts.method} ${path} aborted: missing API_BASE_URL`);
    throw new ApiError(0, 'MISSING_API_URL', undefined, 'API base URL is not configured.');
  }

  const { data: { session }, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) throw new ApiError(401, 'SESSION_ERROR', undefined, sessionError.message);
  if (!session?.access_token) throw new ApiError(401, 'NO_SESSION', undefined, 'Please sign in to continue.');

  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.access_token}`,
    'x-device-id': await getOrCreateDeviceId(),
  };
  if (opts.claimSession) headers['x-claim-session'] = 'true';
  if (opts.ifNoneMatch) headers['If-None-Match'] = opts.ifNoneMatch;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const maxAttempts = opts.method === 'GET' ? 2 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetchWithTimeout(`${API_BASE_URL}${path}`, {
        method: opts.method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch (err) {
      const ms = Date.now() - startedAt;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      const label = isAbort ? 'timeout' : err instanceof Error ? err.message : String(err);
      logDebug('error', 'API', `${opts.method} ${path} ${label} (${ms}ms)`);
      if (isAbort) throw new ApiError(0, 'TIMEOUT', undefined, 'Request timed out. Please try again.');
      throw err;
    }

    const ms = Date.now() - startedAt;
    if (TRANSIENT_STATUSES.has(response.status) && attempt < maxAttempts) {
      const backoff = 250 + Math.floor(Math.random() * 250);
      logDebug('warn', 'API', `${opts.method} ${path} -> ${response.status} retrying in ${backoff}ms`);
      await delay(backoff);
      continue;
    }

    if (response.status === 304) {
      logDebug('info', 'API', `${opts.method} ${path} -> 304 (${ms}ms)`);
      return { status: 304, data: null, etag: response.headers.get('etag') };
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }
    const payload = parsed && typeof parsed === 'object' ? (parsed as ErrorPayload) : null;
    const serverTime = typeof payload?.serverTime === 'string' ? payload.serverTime : undefined;
    if (serverTime) await saveLastVerifiedServerTime(serverTime);

    if (!response.ok) {
      const code = typeof payload?.code === 'string' ? payload.code : undefined;
      logDebug(
        response.status >= 500 ? 'error' : 'warn',
        'API',
        `${opts.method} ${path} -> ${response.status}${code ? ` ${code}` : ''} (${ms}ms)`,
      );
      if (response.status === 401 || response.status === 403) {
        lecturesEtag = null;
        cachedLecturesRes = null;
      }
      let message =
        (typeof payload?.error === 'string' && payload.error) ||
        (typeof payload?.message === 'string' && payload.message) ||
        `Request failed (${response.status})`;
      if (response.status === 403 && code === 'SUBSCRIPTION_EXPIRED') {
        message = 'Your subscription has expired. Please renew to access lectures.';
      } else if (response.status === 403 && code === 'SESSION_ACTIVE_ELSEWHERE') {
        message = 'Your account is active on another device. Please sign in again to continue here.';
      }
      throw new ApiError(response.status, code, serverTime, message);
    }

    logDebug('info', 'API', `${opts.method} ${path} -> ${response.status} (${ms}ms)`);
    if (parsed === null) {
      throw new ApiError(response.status, 'INVALID_RESPONSE', serverTime, 'Invalid server response.');
    }
    return { status: response.status, data: parsed as T, etag: response.headers.get('etag') };
  }

  throw new ApiError(0, 'RETRY_EXHAUSTED', undefined, 'Unable to reach server. Please try again.');
}

export async function fetchLectures(
  claimSession = false,
): Promise<{ lectures: Lecture[]; serverTime: string }> {
  const ifNoneMatch = !claimSession && cachedLecturesRes ? (lecturesEtag ?? undefined) : undefined;
  const res = await apiFetch<{ lectures: Lecture[]; serverTime: string }>('/api/lectures', {
    method: 'GET',
    claimSession,
    ifNoneMatch,
  });
  if (res.status === 304 && cachedLecturesRes) {
    return cachedLecturesRes;
  }
  if (!res.data) {
    throw new ApiError(res.status, 'INVALID_RESPONSE', undefined, 'Invalid server response.');
  }
  if (res.etag) lecturesEtag = res.etag;
  cachedLecturesRes = res.data;
  return res.data;
}

export async function signLectureUrl(req: SignUrlRequest): Promise<SignUrlResponse> {
  const res = await apiFetch<SignUrlResponse>('/api/sign-url', { method: 'POST', body: req });
  return res.data!;
}

export async function refreshOfflineLease(req?: RefreshLeaseRequest): Promise<RefreshLeaseResponse> {
  const res = await apiFetch<RefreshLeaseResponse>('/api/refresh-lease', { method: 'POST', body: req ?? {} });
  return res.data!;
}
