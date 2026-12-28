import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  Lecture,
  LectureVariant,
  QualityOption,
  RefreshLeaseRequest,
  RefreshLeaseResponse,
  SignUrlRequest,
  SignUrlResponse,
} from '../../shared/contracts';

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL ?? '').trim();
const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();

export const isSupabaseConfigured =
  SUPABASE_URL.length > 0 && SUPABASE_ANON_KEY.length > 0;

export const supabaseConfigError = isSupabaseConfigured
  ? null
  : 'Supabase public configuration is missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (or SUPABASE_URL and SUPABASE_ANON_KEY at build time) to enable sign-in.';

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

const STORAGE_PREFIX = 'rl_web_';
const DEVICE_ID_KEY = `${STORAGE_PREFIX}device_id`;
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;
const ACTIVE_LECTURE_KEY = `${STORAGE_PREFIX}active_lecture`;
const PROGRESS_PREFIX = `${STORAGE_PREFIX}progress_`;

export const QUALITY_ORDER: readonly QualityOption[] = [
  'audio',
  '360p',
  '480p',
  '720p',
  '1080p',
];

export const QUALITY_LABELS: Record<QualityOption, string> = {
  audio: 'Audio-Only',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};

const QUALITY_RANK: Record<QualityOption, number> = {
  audio: 0,
  '360p': 1,
  '480p': 2,
  '720p': 3,
  '1080p': 4,
};

export const PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2];

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly serverTime?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    serverTime?: string
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.serverTime = serverTime;
  }
}

export interface LecturesResponse {
  lectures: Lecture[];
  serverTime: string;
}

export interface TranscriptCue {
  id: number;
  start: number;
  end: number;
  text: string;
}

export interface LectureProgress {
  positionSeconds: number;
  durationSeconds: number;
  playbackRate: number;
  lastQuality: QualityOption;
  updatedAt: string;
}

export interface WebSettings {
  dailyBudgetMb: number;
  demoUrlTtlSeconds: number | null;
  demoSubscriptionExpired: boolean;
}

export const DEFAULT_WEB_SETTINGS: WebSettings = {
  dailyBudgetMb: 1500,
  demoUrlTtlSeconds: null,
  demoSubscriptionExpired: false,
};

interface NetworkInformationLike {
  effectiveType?: string;
  type?: string;
  saveData?: boolean;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

function removeStorage(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function getOrCreateDeviceId(): string {
  const existing = readStorage(DEVICE_ID_KEY)?.trim();
  if (existing) {
    return existing;
  }
  const created = `web-${generateId()}`;
  writeStorage(DEVICE_ID_KEY, created);
  return created;
}

interface ApiRequestOptions {
  method: 'GET' | 'POST';
  body?: unknown;
  claimSession?: boolean;
  signal?: AbortSignal;
}

async function requestApi<T>(
  path: string,
  accessToken: string,
  options: ApiRequestOptions
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'x-device-id': getOrCreateDeviceId(),
  };

  if (options.claimSession) {
    headers['x-claim-session'] = 'true';
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach RadiantLearn API. Check your connection.');
  }

  const contentType = response.headers.get('content-type') ?? '';
  let parsed: Record<string, unknown> | null = null;
  if (contentType.includes('application/json')) {
    try {
      const json: unknown = await response.json();
      if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const code =
      typeof parsed?.code === 'string' && parsed.code.length > 0
        ? parsed.code
        : `HTTP_${response.status}`;
    const serverTime =
      typeof parsed?.serverTime === 'string' ? parsed.serverTime : undefined;
    const message =
      typeof parsed?.error === 'string' && parsed.error.length > 0
        ? parsed.error
        : `Request failed with status ${response.status}`;
    throw new ApiError(response.status, code, message, serverTime);
  }

  if (!parsed) {
    throw new ApiError(response.status, 'INVALID_RESPONSE', 'Unexpected server response.');
  }

  return parsed as unknown as T;
}

export async function fetchLectures(
  accessToken: string,
  claimSession = false,
  signal?: AbortSignal
): Promise<LecturesResponse> {
  return requestApi<LecturesResponse>('/api/lectures', accessToken, {
    method: 'GET',
    claimSession,
    signal,
  });
}

export async function signLectureUrl(
  accessToken: string,
  payload: SignUrlRequest,
  claimSession = false,
  signal?: AbortSignal
): Promise<SignUrlResponse> {
  return requestApi<SignUrlResponse>('/api/sign-url', accessToken, {
    method: 'POST',
    body: payload,
    claimSession,
    signal,
  });
}

export async function refreshLease(
  accessToken: string,
  payload: RefreshLeaseRequest = {},
  claimSession = false,
  signal?: AbortSignal
): Promise<RefreshLeaseResponse> {
  return requestApi<RefreshLeaseResponse>('/api/refresh-lease', accessToken, {
    method: 'POST',
    body: payload,
    claimSession,
    signal,
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 MB';
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  if (mb >= 100) {
    return `${mb.toFixed(0)} MB`;
  }
  if (mb >= 1) {
    return `${mb.toFixed(1)} MB`;
  }
  return `${mb.toFixed(2)} MB`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '0:00';
  }
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const paddedSecs = secs.toString().padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${paddedSecs}`;
  }
  return `${mins}:${paddedSecs}`;
}

export function sortVariants(variants: readonly LectureVariant[]): LectureVariant[] {
  return [...variants].sort(
    (a, b) => QUALITY_RANK[a.quality] - QUALITY_RANK[b.quality]
  );
}

export function pickDefaultQuality(
  variants: readonly LectureVariant[]
): QualityOption | null {
  if (variants.length === 0) {
    return null;
  }

  const nav =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { connection?: NetworkInformationLike })
      : null;
  const connection = nav?.connection;
  const effectiveType = connection?.effectiveType?.toLowerCase() ?? '';
  const connType = connection?.type?.toLowerCase() ?? '';
  const isCellularOrSave =
    Boolean(connection?.saveData) ||
    connType === 'cellular' ||
    effectiveType === 'slow-2g' ||
    effectiveType === '2g' ||
    effectiveType === '3g';

  const target: QualityOption = isCellularOrSave ? '480p' : '720p';
  const exact = variants.find((v) => v.quality === target);
  if (exact) {
    return exact.quality;
  }

  const videoVariants = variants.filter((v) => v.quality !== 'audio');
  if (videoVariants.length === 0) {
    return variants[0].quality;
  }

  const targetRank = QUALITY_RANK[target];
  let best = videoVariants[0];
  let bestDiff = Math.abs(QUALITY_RANK[best.quality] - targetRank);

  for (let i = 1; i < videoVariants.length; i += 1) {
    const candidate = videoVariants[i];
    const diff = Math.abs(QUALITY_RANK[candidate.quality] - targetRank);
    if (
      diff < bestDiff ||
      (diff === bestDiff && QUALITY_RANK[candidate.quality] < QUALITY_RANK[best.quality])
    ) {
      best = candidate;
      bestDiff = diff;
    }
  }

  return best.quality;
}

function parseTimestamp(raw: string): number | null {
  const match = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4].padEnd(3, '0'));
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(millis)
  ) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function cleanCaptionText(raw: string): string {
  return raw
    .replace(/<\/?(?:i|b|u|s|font|c)(?:\s+[^>]*)?>/gi, '')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

export function parseSrt(raw: string): TranscriptCue[] {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: TranscriptCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) {
      continue;
    }

    let timeLineIdx = 0;
    let id = cues.length + 1;
    if (/^\d+$/.test(lines[0])) {
      id = Number(lines[0]);
      timeLineIdx = 1;
    }

    const timeLine = lines[timeLineIdx];
    if (!timeLine || !timeLine.includes('-->')) {
      continue;
    }

    const parts = timeLine.split('-->');
    if (parts.length < 2) {
      continue;
    }
    const start = parseTimestamp(parts[0]);
    const endRaw = parts[1].trim().split(/\s+/)[0] ?? '';
    const end = parseTimestamp(endRaw);
    if (start === null || end === null) {
      continue;
    }

    const text = cleanCaptionText(lines.slice(timeLineIdx + 1).join('\n'));
    if (!text) {
      continue;
    }

    cues.push({
      id,
      start,
      end: end >= start ? end : start,
      text,
    });
  }

  return cues;
}

export function findActiveCueIndex(
  cues: readonly TranscriptCue[],
  currentTime: number
): number {
  if (cues.length === 0 || !Number.isFinite(currentTime)) {
    return -1;
  }

  let low = 0;
  let high = cues.length - 1;
  let candidate = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    if (cues[mid].start <= currentTime) {
      candidate = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (candidate === -1) {
    return -1;
  }

  const cue = cues[candidate];
  if (currentTime <= cue.end + 0.15) {
    return candidate;
  }

  return -1;
}

function isQualityOption(value: unknown): value is QualityOption {
  return (
    typeof value === 'string' &&
    (QUALITY_ORDER as readonly string[]).includes(value)
  );
}

export function getLectureProgress(lectureId: string): LectureProgress | null {
  const raw = readStorage(`${PROGRESS_PREFIX}${lectureId}`);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LectureProgress>;
    if (
      typeof parsed.positionSeconds !== 'number' ||
      !Number.isFinite(parsed.positionSeconds) ||
      typeof parsed.durationSeconds !== 'number' ||
      !Number.isFinite(parsed.durationSeconds) ||
      typeof parsed.playbackRate !== 'number' ||
      !Number.isFinite(parsed.playbackRate) ||
      !isQualityOption(parsed.lastQuality) ||
      typeof parsed.updatedAt !== 'string'
    ) {
      return null;
    }
    return {
      positionSeconds: Math.max(0, parsed.positionSeconds),
      durationSeconds: Math.max(0, parsed.durationSeconds),
      playbackRate: Math.min(2, Math.max(0.5, parsed.playbackRate)),
      lastQuality: parsed.lastQuality,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export function saveLectureProgress(
  lectureId: string,
  progress: LectureProgress
): void {
  writeStorage(`${PROGRESS_PREFIX}${lectureId}`, JSON.stringify(progress));
}

export function getAllLectureProgress(): Record<string, LectureProgress> {
  const map: Record<string, LectureProgress> = {};
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(PROGRESS_PREFIX)) {
        continue;
      }
      const lectureId = key.slice(PROGRESS_PREFIX.length);
      const item = getLectureProgress(lectureId);
      if (item) {
        map[lectureId] = item;
      }
    }
  } catch {
    return {};
  }
  return map;
}

export function getWebSettings(): WebSettings {
  const raw = readStorage(SETTINGS_KEY);
  if (!raw) {
    return { ...DEFAULT_WEB_SETTINGS };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WebSettings>;
    const budget =
      typeof parsed.dailyBudgetMb === 'number' &&
      Number.isFinite(parsed.dailyBudgetMb) &&
      parsed.dailyBudgetMb >= 50
        ? Math.round(parsed.dailyBudgetMb)
        : DEFAULT_WEB_SETTINGS.dailyBudgetMb;
    const ttl =
      parsed.demoUrlTtlSeconds === null
        ? null
        : typeof parsed.demoUrlTtlSeconds === 'number' &&
            Number.isFinite(parsed.demoUrlTtlSeconds)
          ? Math.min(3600, Math.max(15, Math.round(parsed.demoUrlTtlSeconds)))
          : null;
    const expired = Boolean(parsed.demoSubscriptionExpired);
    return {
      dailyBudgetMb: budget,
      demoUrlTtlSeconds: ttl,
      demoSubscriptionExpired: expired,
    };
  } catch {
    return { ...DEFAULT_WEB_SETTINGS };
  }
}

export function saveWebSettings(settings: WebSettings): void {
  writeStorage(SETTINGS_KEY, JSON.stringify(settings));
}

export function getActiveLectureId(): string | null {
  return readStorage(ACTIVE_LECTURE_KEY);
}

export function saveActiveLectureId(lectureId: string | null): void {
  if (!lectureId) {
    removeStorage(ACTIVE_LECTURE_KEY);
  } else {
    writeStorage(ACTIVE_LECTURE_KEY, lectureId);
  }
}

export function clearUserWebData(): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key && key.startsWith(STORAGE_PREFIX)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors on logout
  }
}
