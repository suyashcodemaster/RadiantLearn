import type {
  Lecture,
  RefreshLeaseRequest,
  RefreshLeaseResponse,
  SignUrlRequest,
  SignUrlResponse,
} from '../../../shared/contracts';
import { API_BASE_URL } from '../config';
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

interface RequestOptions {
  method: 'GET' | 'POST';
  body?: unknown;
  claimSession?: boolean;
}

interface ErrorPayload {
  error?: string;
  message?: string;
  code?: string;
  serverTime?: string;
}

async function apiFetch<T>(path: string, options: RequestOptions): Promise<T> {
  if (!API_BASE_URL) {
    throw new ApiError(0, 'MISSING_API_URL', undefined, 'API base URL is not configured.');
  }

  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();

  if (sessionError) {
    throw new ApiError(401, 'SESSION_ERROR', undefined, sessionError.message);
  }
  if (!session?.access_token) {
    throw new ApiError(401, 'NO_SESSION', undefined, 'Please sign in to continue.');
  }

  const deviceId = await getOrCreateDeviceId();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.access_token}`,
    'x-device-id': deviceId,
  };

  if (options.claimSession) {
    headers['x-claim-session'] = 'true';
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  const payload = parsed && typeof parsed === 'object' ? (parsed as ErrorPayload) : null;
  const serverTime = typeof payload?.serverTime === 'string' ? payload.serverTime : undefined;
  if (serverTime) {
    await saveLastVerifiedServerTime(serverTime);
  }

  if (!response.ok) {
    const code = typeof payload?.code === 'string' ? payload.code : undefined;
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

  if (parsed === null) {
    throw new ApiError(response.status, 'INVALID_RESPONSE', serverTime, 'Invalid server response.');
  }

  return parsed as T;
}

export async function fetchLectures(
  claimSession = false,
): Promise<{ lectures: Lecture[]; serverTime: string }> {
  return apiFetch<{ lectures: Lecture[]; serverTime: string }>('/api/lectures', {
    method: 'GET',
    claimSession,
  });
}

export async function signLectureUrl(req: SignUrlRequest): Promise<SignUrlResponse> {
  return apiFetch<SignUrlResponse>('/api/sign-url', {
    method: 'POST',
    body: req,
  });
}

export async function refreshOfflineLease(
  req?: RefreshLeaseRequest,
): Promise<RefreshLeaseResponse> {
  return apiFetch<RefreshLeaseResponse>('/api/refresh-lease', {
    method: 'POST',
    body: req ?? {},
  });
}
