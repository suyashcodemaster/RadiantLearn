import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Lecture, LectureVariant, QualityOption, RefreshLeaseRequest, RefreshLeaseResponse, SignUrlRequest, SignUrlResponse } from '../../shared/contracts';

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL ?? '').trim();
const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();

export const isSupabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
export const supabaseConfigError = isSupabaseConfigured
  ? null
  : 'Supabase public configuration is missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (or SUPABASE_URL and SUPABASE_ANON_KEY at build time) to enable sign-in.';

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    })
  : null;

const STORAGE_PREFIX = 'rl_web_';
const DEVICE_ID_KEY = `${STORAGE_PREFIX}device_id`;
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;
const ACTIVE_LECTURE_KEY = `${STORAGE_PREFIX}active_lecture`;
const DAILY_USAGE_KEY = `${STORAGE_PREFIX}daily_usage`;
const PROGRESS_PREFIX = `${STORAGE_PREFIX}progress_`;

export const QUALITY_ORDER: readonly QualityOption[] = ['audio', '360p', '480p', '720p', '1080p'];
const QUALITY_RANK: Record<QualityOption, number> = { audio: 0, '360p': 1, '480p': 2, '720p': 3, '1080p': 4 };
export const PLAYBACK_RATES: readonly number[] = [0.5, 0.75, 1, 1.25, 1.5, 2];

export const formatQualityLabel = (q: QualityOption): string => (q === 'audio' ? 'Audio-Only' : q);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly serverTime?: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface LecturesResponse { lectures: Lecture[]; serverTime: string }
export interface TranscriptCue { id: number; start: number; end: number; text: string }
export interface LectureProgress {
  positionSeconds: number;
  durationSeconds: number;
  playbackRate: number;
  lastQuality: QualityOption;
  updatedAt: string;
}
export interface WebSettings {
  defaultWifiQuality: QualityOption;
  defaultCellularQuality: QualityOption;
  showDailyDataBar: boolean;
  dailyBudgetMb: number;
  demoUrlTtlSeconds: number | null;
  demoSubscriptionExpired: boolean;
}
export interface DailyUsageState {
  dateKey: string;
  usedBytes: number;
}

const DEFAULT_WEB_SETTINGS: WebSettings = {
  defaultWifiQuality: '720p',
  defaultCellularQuality: '480p',
  showDailyDataBar: true,
  dailyBudgetMb: 1500,
  demoUrlTtlSeconds: null,
  demoSubscriptionExpired: false,
};

interface NetworkInformationLike { effectiveType?: string; type?: string; saveData?: boolean }

const readStorage = (key: string): string | null => { try { return window.localStorage.getItem(key); } catch { return null; } };
const writeStorage = (key: string, value: string): void => { try { window.localStorage.setItem(key, value); } catch { /* ignore */ } };
const removeStorage = (key: string): void => { try { window.localStorage.removeItem(key); } catch { /* ignore */ } };

const todayKey = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function getOrCreateDeviceId(): string {
  const existing = readStorage(DEVICE_ID_KEY)?.trim();
  if (existing) return existing;
  let id: string;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    id = crypto.randomUUID();
  } else {
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const created = `web-${id}`;
  writeStorage(DEVICE_ID_KEY, created);
  return created;
}

async function requestApi<T>(
  path: string,
  accessToken: string,
  opts: { method: 'GET' | 'POST'; body?: unknown; claimSession?: boolean; signal?: AbortSignal }
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'x-device-id': getOrCreateDeviceId(),
  };
  if (opts.claimSession) headers['x-claim-session'] = 'true';
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(path, {
      method: opts.method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach RadiantLearn. Check your connection.');
  }

  let parsed: Record<string, unknown> | null = null;
  if ((response.headers.get('content-type') ?? '').includes('application/json')) {
    try {
      const json: unknown = await response.json();
      if (typeof json === 'object' && json !== null && !Array.isArray(json)) parsed = json as Record<string, unknown>;
    } catch { parsed = null; }
  }

  if (!response.ok) {
    const code = typeof parsed?.code === 'string' && parsed.code ? parsed.code : `HTTP_${response.status}`;
    const serverTime = typeof parsed?.serverTime === 'string' ? parsed.serverTime : undefined;
    const message = typeof parsed?.error === 'string' && parsed.error ? parsed.error : `Request failed with status ${response.status}`;
    throw new ApiError(response.status, code, message, serverTime);
  }
  if (!parsed) throw new ApiError(response.status, 'INVALID_RESPONSE', 'Unexpected server response.');
  return parsed as unknown as T;
}

export const fetchLectures = (token: string, claimSession = false, signal?: AbortSignal) =>
  requestApi<LecturesResponse>('/api/lectures', token, { method: 'GET', claimSession, signal });

export const signLectureUrl = (token: string, body: SignUrlRequest, claimSession = false, signal?: AbortSignal) =>
  requestApi<SignUrlResponse>('/api/sign-url', token, { method: 'POST', body, claimSession, signal });

export const refreshLease = (token: string, body: RefreshLeaseRequest = {}, claimSession = false, signal?: AbortSignal) =>
  requestApi<RefreshLeaseResponse>('/api/refresh-lease', token, { method: 'POST', body, claimSession, signal });

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 100) return `${mb.toFixed(0)} MB`;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = (total % 60).toString().padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mins.toString().padStart(2, '0')}:${secs}` : `${mins}:${secs}`;
}

export const sortVariants = (variants: readonly LectureVariant[]): LectureVariant[] =>
  [...variants].sort((a, b) => QUALITY_RANK[a.quality] - QUALITY_RANK[b.quality]);

export function isCellularConnection(): boolean {
  const conn = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: NetworkInformationLike }).connection : undefined;
  const eff = conn?.effectiveType?.toLowerCase() ?? '';
  return Boolean(conn?.saveData) || conn?.type?.toLowerCase() === 'cellular' || ['slow-2g', '2g', '3g'].includes(eff);
}

export function pickDefaultQuality(variants: readonly LectureVariant[], preferred?: QualityOption): QualityOption | null {
  if (variants.length === 0) return null;
  const target: QualityOption = preferred ?? (isCellularConnection() ? '480p' : '720p');
  if (variants.some((v) => v.quality === target)) return target;

  const video = variants.filter((v) => v.quality !== 'audio');
  if (video.length === 0) return variants[0].quality;
  if (target === 'audio') return sortVariants(video)[0].quality;
  const rank = QUALITY_RANK[target];
  return video.reduce((best, cur) => {
    const curDiff = Math.abs(QUALITY_RANK[cur.quality] - rank);
    const bestDiff = Math.abs(QUALITY_RANK[best.quality] - rank);
    return curDiff < bestDiff || (curDiff === bestDiff && QUALITY_RANK[cur.quality] < QUALITY_RANK[best.quality]) ? cur : best;
  }).quality;
}

function parseTimestamp(raw: string): number | null {
  const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const sec = (m[1] ? Number(m[1]) : 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
  return Number.isFinite(sec) ? sec : null;
}

export function parseSrt(raw: string): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  for (const block of raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const isIndexed = /^\d+$/.test(lines[0]);
    const timeIdx = isIndexed ? 1 : 0;
    const timeLine = lines[timeIdx];
    if (!timeLine?.includes('-->')) continue;
    const [startRaw, rest = ''] = timeLine.split('-->');
    const start = parseTimestamp(startRaw);
    const end = parseTimestamp(rest.trim().split(/\s+/)[0] ?? '');
    if (start === null || end === null) continue;
    const text = lines.slice(timeIdx + 1).join('\n').replace(/<\/?(?:i|b|u|s|font|c)(?:\s+[^>]*)?>/gi, '').trim();
    if (text) cues.push({ id: isIndexed ? Number(lines[0]) : cues.length + 1, start, end: Math.max(start, end), text });
  }
  return cues;
}

export function findActiveCueIndex(cues: readonly TranscriptCue[], currentTime: number): number {
  if (cues.length === 0 || !Number.isFinite(currentTime)) return -1;
  let lo = 0, hi = cues.length - 1, candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= currentTime) { candidate = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return candidate !== -1 && currentTime <= cues[candidate].end + 0.15 ? candidate : -1;
}

const isQualityOption = (v: unknown): v is QualityOption => typeof v === 'string' && (QUALITY_ORDER as readonly string[]).includes(v);

function parseProgress(raw: string | null): LectureProgress | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<LectureProgress>;
    if (
      typeof p.positionSeconds !== 'number' || !Number.isFinite(p.positionSeconds) ||
      typeof p.durationSeconds !== 'number' || !Number.isFinite(p.durationSeconds) ||
      typeof p.playbackRate !== 'number' || !Number.isFinite(p.playbackRate) ||
      !isQualityOption(p.lastQuality) || typeof p.updatedAt !== 'string'
    ) return null;
    return {
      positionSeconds: Math.max(0, p.positionSeconds),
      durationSeconds: Math.max(0, p.durationSeconds),
      playbackRate: Math.min(2, Math.max(0.5, p.playbackRate)),
      lastQuality: p.lastQuality,
      updatedAt: p.updatedAt,
    };
  } catch { return null; }
}

export const saveLectureProgress = (id: string, progress: LectureProgress): void =>
  writeStorage(`${PROGRESS_PREFIX}${id}`, JSON.stringify(progress));

export function getAllLectureProgress(): Record<string, LectureProgress> {
  const map: Record<string, LectureProgress> = {};
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key?.startsWith(PROGRESS_PREFIX)) continue;
      const item = parseProgress(window.localStorage.getItem(key));
      if (item) map[key.slice(PROGRESS_PREFIX.length)] = item;
    }
  } catch { return {}; }
  return map;
}

export function getWebSettings(): WebSettings {
  const raw = readStorage(SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_WEB_SETTINGS };
  try {
    const p = JSON.parse(raw) as Partial<WebSettings>;
    return {
      defaultWifiQuality: isQualityOption(p.defaultWifiQuality) ? p.defaultWifiQuality : DEFAULT_WEB_SETTINGS.defaultWifiQuality,
      defaultCellularQuality: isQualityOption(p.defaultCellularQuality) ? p.defaultCellularQuality : DEFAULT_WEB_SETTINGS.defaultCellularQuality,
      showDailyDataBar: typeof p.showDailyDataBar === 'boolean' ? p.showDailyDataBar : DEFAULT_WEB_SETTINGS.showDailyDataBar,
      dailyBudgetMb: typeof p.dailyBudgetMb === 'number' && Number.isFinite(p.dailyBudgetMb) && p.dailyBudgetMb >= 50
        ? Math.round(p.dailyBudgetMb) : DEFAULT_WEB_SETTINGS.dailyBudgetMb,
      demoUrlTtlSeconds: typeof p.demoUrlTtlSeconds === 'number' && Number.isFinite(p.demoUrlTtlSeconds)
        ? Math.min(3600, Math.max(15, Math.round(p.demoUrlTtlSeconds))) : null,
      demoSubscriptionExpired: Boolean(p.demoSubscriptionExpired),
    };
  } catch { return { ...DEFAULT_WEB_SETTINGS }; }
}

export const saveWebSettings = (s: WebSettings): void => writeStorage(SETTINGS_KEY, JSON.stringify(s));
export const getActiveLectureId = (): string | null => readStorage(ACTIVE_LECTURE_KEY);
export const saveActiveLectureId = (id: string | null): void => id ? writeStorage(ACTIVE_LECTURE_KEY, id) : removeStorage(ACTIVE_LECTURE_KEY);

export function getDailyUsage(): DailyUsageState {
  const today = todayKey();
  const raw = readStorage(DAILY_USAGE_KEY);
  if (!raw) return { dateKey: today, usedBytes: 0 };
  try {
    const p = JSON.parse(raw) as Partial<DailyUsageState>;
    if (p.dateKey === today && typeof p.usedBytes === 'number' && Number.isFinite(p.usedBytes) && p.usedBytes >= 0) {
      return { dateKey: today, usedBytes: p.usedBytes };
    }
  } catch { /* reset */ }
  return { dateKey: today, usedBytes: 0 };
}

export function addDailyStreamBytes(bytes: number): DailyUsageState {
  const current = getDailyUsage();
  if (!Number.isFinite(bytes) || bytes <= 0) return current;
  const next: DailyUsageState = { dateKey: current.dateKey, usedBytes: Math.round(current.usedBytes + bytes) };
  writeStorage(DAILY_USAGE_KEY, JSON.stringify(next));
  return next;
}

export function clearUserWebData(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
    }
    keys.forEach((k) => window.localStorage.removeItem(k));
  } catch { /* ignore */ }
}
