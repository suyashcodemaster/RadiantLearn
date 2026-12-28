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

async function apiFetch<T>(
  path: string,
  opts: { method: 'GET' | 'POST'; body?: unknown; claimSession?: boolean },
): Promise<T> {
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
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: opts.method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (err) {
    const ms = Date.now() - startedAt;
    logDebug('error', 'API', `${opts.method} ${path} network error (${ms}ms): ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }

  const ms = Date.now() - startedAt;
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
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
  return parsed as T;
}

export const fetchLectures = (claimSession = false): Promise<{ lectures: Lecture[]; serverTime: string }> =>
  apiFetch('/api/lectures', { method: 'GET', claimSession });

export const signLectureUrl = (req: SignUrlRequest): Promise<SignUrlResponse> =>
  apiFetch('/api/sign-url', { method: 'POST', body: req });

export const refreshOfflineLease = (req?: RefreshLeaseRequest): Promise<RefreshLeaseResponse> =>
  apiFetch('/api/refresh-lease', { method: 'POST', body: req ?? {} });
