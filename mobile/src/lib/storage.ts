import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type {
  BookmarkNote,
  DownloadRecord,
  Lecture,
  OfflineLease,
  QualityOption,
  StudyStreakState,
} from '../../../shared/contracts';
import { DEFAULT_DAILY_CAP_MB } from '../config';
import { clearAuthStorage, generateRandomHex } from './supabase';

export interface UserSettings {
  wifiOnlyDownloads: boolean;
  dailyCellularCapMb: number;
  defaultWifiQuality: QualityOption;
  defaultCellularQuality: QualityOption;
  showDailyDataBar: boolean;
  demoUrlTtlSeconds: number | null;
  demoLeaseMinutes: number | null;
  demoSubscriptionExpired: boolean;
}

export interface LectureProgress {
  positionSeconds: number;
  durationSeconds: number;
  playbackRate: number;
  lastQuality: QualityOption;
  updatedAt: string;
  completedPromptDismissed?: boolean;
}

export interface DataUsageState {
  dateKey: string;
  dailyCellularBytes: number;
  byLectureBytes: Record<string, number>;
}

const KEYS = {
  settings: 'rl_settings',
  progress: 'rl_progress',
  downloads: 'rl_downloads',
  dataUsage: 'rl_data_usage',
  lecturesCache: 'rl_lectures_cache',
  bookmarks: 'rl_bookmarks',
  studyStreak: 'rl_study_streak',
} as const;
const LEASE_KEY = 'rl_offline_lease';
const SERVER_TIME_KEY = 'rl_last_verified_server_time';
const ENC_KEY = 'rl_user_encryption_key';
const DEBOUNCE_MS = 200;
const STORE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};
const VALID_QUALITIES = new Set<QualityOption>(['audio', '360p', '480p', '720p', '1080p']);
const isQuality = (v: unknown): v is QualityOption => typeof v === 'string' && VALID_QUALITIES.has(v as QualityOption);
const DEFAULT_SETTINGS: UserSettings = {
  wifiOnlyDownloads: true,
  dailyCellularCapMb: DEFAULT_DAILY_CAP_MB,
  defaultWifiQuality: '720p',
  defaultCellularQuality: '480p',
  showDailyDataBar: true,
  demoUrlTtlSeconds: null,
  demoLeaseMinutes: null,
  demoSubscriptionExpired: false,
};
const EMPTY_STREAK: StudyStreakState = { currentStreak: 0, longestStreak: 0, lastStudyDateKey: null };

const memCache = new Map<string, unknown>();
const pendingWrites = new Map<string, string>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
let inFlightFlush: Promise<void> = Promise.resolve();

const settingsListeners = new Set<(s: UserSettings) => void>();
const progressListeners = new Set<(p: Record<string, LectureProgress>) => void>();
const streakListeners = new Set<(s: StudyStreakState) => void>();

export function subscribeSettings(listener: (s: UserSettings) => void): () => void {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

export function subscribeProgress(listener: (p: Record<string, LectureProgress>) => void): () => void {
  progressListeners.add(listener);
  return () => { progressListeners.delete(listener); };
}

export function subscribeStudyStreak(listener: (s: StudyStreakState) => void): () => void {
  streakListeners.add(listener);
  return () => { streakListeners.delete(listener); };
}

function getDateKey(dayOffset = 0): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function readCached<T>(key: string, fallback: T): Promise<T> {
  if (memCache.has(key)) return memCache.get(key) as T;
  const raw = await AsyncStorage.getItem(key);
  if (!raw) {
    memCache.set(key, fallback);
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw) as T;
    memCache.set(key, parsed);
    return parsed;
  } catch (err) {
    console.warn(`Corrupted JSON in AsyncStorage "${key}":`, err);
    memCache.set(key, fallback);
    return fallback;
  }
}

function cancelPending(key?: string): void {
  if (key !== undefined) {
    const t = pendingTimers.get(key);
    if (t) clearTimeout(t);
    pendingTimers.delete(key);
    pendingWrites.delete(key);
    return;
  }
  for (const t of pendingTimers.values()) clearTimeout(t);
  pendingTimers.clear();
  pendingWrites.clear();
}

async function writeImmediate<T>(key: string, value: T): Promise<void> {
  cancelPending(key);
  memCache.set(key, value);
  await AsyncStorage.setItem(key, JSON.stringify(value));
}

function writeDebounced<T>(key: string, value: T): void {
  memCache.set(key, value);
  pendingWrites.set(key, JSON.stringify(value));
  const existing = pendingTimers.get(key);
  if (existing) clearTimeout(existing);
  pendingTimers.set(
    key,
    setTimeout(() => {
      pendingTimers.delete(key);
      void flushStorageWrites().catch((err) => console.warn('Debounced storage flush failed:', err));
    }, DEBOUNCE_MS),
  );
}

export async function flushStorageWrites(): Promise<void> {
  const run = async (): Promise<void> => {
    for (const t of pendingTimers.values()) clearTimeout(t);
    pendingTimers.clear();
    if (pendingWrites.size === 0) return;
    const entries = Object.fromEntries(pendingWrites.entries());
    pendingWrites.clear();
    await AsyncStorage.setMany(entries);
  };
  const next = inFlightFlush.catch(() => undefined).then(run);
  inFlightFlush = next;
  return next;
}

export async function getSettings(): Promise<UserSettings> {
  const s = await readCached<Partial<UserSettings>>(KEYS.settings, {});
  return {
    wifiOnlyDownloads: typeof s.wifiOnlyDownloads === 'boolean' ? s.wifiOnlyDownloads : true,
    dailyCellularCapMb:
      typeof s.dailyCellularCapMb === 'number' && Number.isFinite(s.dailyCellularCapMb) && s.dailyCellularCapMb > 0
        ? s.dailyCellularCapMb
        : DEFAULT_DAILY_CAP_MB,
    defaultWifiQuality: isQuality(s.defaultWifiQuality) ? s.defaultWifiQuality : DEFAULT_SETTINGS.defaultWifiQuality,
    defaultCellularQuality: isQuality(s.defaultCellularQuality)
      ? s.defaultCellularQuality
      : DEFAULT_SETTINGS.defaultCellularQuality,
    showDailyDataBar: typeof s.showDailyDataBar === 'boolean' ? s.showDailyDataBar : DEFAULT_SETTINGS.showDailyDataBar,
    demoUrlTtlSeconds:
      typeof s.demoUrlTtlSeconds === 'number' && Number.isFinite(s.demoUrlTtlSeconds) ? s.demoUrlTtlSeconds : null,
    demoLeaseMinutes:
      typeof s.demoLeaseMinutes === 'number' && Number.isFinite(s.demoLeaseMinutes) ? s.demoLeaseMinutes : null,
    demoSubscriptionExpired: s.demoSubscriptionExpired === true,
  };
}

export async function saveSettings(partial: Partial<UserSettings>): Promise<UserSettings> {
  const next: UserSettings = { ...(await getSettings()), ...partial };
  await writeImmediate(KEYS.settings, next);
  for (const listener of settingsListeners) listener(next);
  return next;
}

export async function getAllProgress(): Promise<Record<string, LectureProgress>> {
  const stored = await readCached<Record<string, LectureProgress> | null>(KEYS.progress, null);
  return stored && typeof stored === 'object' ? { ...stored } : {};
}

export async function getProgress(lectureId: string): Promise<LectureProgress | null> {
  return (await getAllProgress())[lectureId] ?? null;
}

export async function saveProgress(lectureId: string, progress: LectureProgress): Promise<void> {
  const next = { ...(await getAllProgress()), [lectureId]: progress };
  writeDebounced(KEYS.progress, next);
  for (const listener of progressListeners) listener(next);
}

export async function getDownloads(): Promise<Record<string, DownloadRecord>> {
  const stored = await readCached<Record<string, DownloadRecord> | null>(KEYS.downloads, null);
  return stored && typeof stored === 'object' ? { ...stored } : {};
}

export async function saveDownload(record: DownloadRecord): Promise<void> {
  const next = { ...(await getDownloads()), [record.lectureId]: record };
  writeDebounced(KEYS.downloads, next);
}

export async function removeDownload(lectureId: string): Promise<void> {
  const all = await getDownloads();
  if (!(lectureId in all)) return;
  delete all[lectureId];
  await writeImmediate(KEYS.downloads, all);
}

export async function getDataUsage(): Promise<DataUsageState> {
  const today = getDateKey();
  const stored = await readCached<Partial<DataUsageState> | null>(KEYS.dataUsage, null);
  const byLectureBytes =
    stored?.byLectureBytes && typeof stored.byLectureBytes === 'object' ? { ...stored.byLectureBytes } : {};
  const dailyCellularBytes =
    stored?.dateKey === today && typeof stored.dailyCellularBytes === 'number' && Number.isFinite(stored.dailyCellularBytes)
      ? stored.dailyCellularBytes
      : 0;
  return { dateKey: today, dailyCellularBytes, byLectureBytes };
}

export async function saveDataUsage(state: DataUsageState): Promise<void> {
  await writeImmediate(KEYS.dataUsage, state);
}

export async function getCachedLectures(): Promise<Lecture[]> {
  const stored = await readCached<Lecture[] | null>(KEYS.lecturesCache, null);
  return Array.isArray(stored) ? stored.slice() : [];
}

export async function saveCachedLectures(lectures: Lecture[]): Promise<void> {
  await writeImmediate(KEYS.lecturesCache, lectures);
}

async function getAllBookmarks(): Promise<Record<string, BookmarkNote[]>> {
  const stored = await readCached<Record<string, BookmarkNote[]> | null>(KEYS.bookmarks, null);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function getBookmarks(lectureId: string): Promise<BookmarkNote[]> {
  const list = (await getAllBookmarks())[lectureId];
  return Array.isArray(list) ? list.slice() : [];
}

export async function saveBookmark(
  lectureId: string,
  timestampSeconds: number,
  text: string,
): Promise<BookmarkNote[]> {
  const trimmed = text.trim();
  const all = await getAllBookmarks();
  const current = Array.isArray(all[lectureId]) ? all[lectureId].slice() : [];
  if (!trimmed) return current;

  const note: BookmarkNote = {
    id: generateRandomHex(8),
    lectureId,
    timestampSeconds: Number.isFinite(timestampSeconds) ? Math.max(0, timestampSeconds) : 0,
    text: trimmed,
    createdAt: new Date().toISOString(),
  };

  // Binary search insertion keeps notes sorted by timestampSeconds in O(log n) search time.
  let lo = 0;
  let hi = current.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (current[mid].timestampSeconds <= note.timestampSeconds) lo = mid + 1;
    else hi = mid;
  }
  current.splice(lo, 0, note);
  await writeImmediate(KEYS.bookmarks, { ...all, [lectureId]: current });
  return current.slice();
}

export async function deleteBookmark(lectureId: string, bookmarkId: string): Promise<BookmarkNote[]> {
  const all = await getAllBookmarks();
  const current = Array.isArray(all[lectureId]) ? all[lectureId] : [];
  const next = current.filter((b) => b.id !== bookmarkId);
  await writeImmediate(KEYS.bookmarks, { ...all, [lectureId]: next });
  return next.slice();
}

export async function getStudyStreak(): Promise<StudyStreakState> {
  const s = await readCached<Partial<StudyStreakState> | null>(KEYS.studyStreak, null);
  if (!s || typeof s !== 'object') return { ...EMPTY_STREAK };
  return {
    currentStreak: typeof s.currentStreak === 'number' && Number.isFinite(s.currentStreak) ? s.currentStreak : 0,
    longestStreak: typeof s.longestStreak === 'number' && Number.isFinite(s.longestStreak) ? s.longestStreak : 0,
    lastStudyDateKey: typeof s.lastStudyDateKey === 'string' ? s.lastStudyDateKey : null,
  };
}

export async function recordStudyActivity(): Promise<StudyStreakState> {
  const current = await getStudyStreak();
  const today = getDateKey();
  if (current.lastStudyDateKey === today) return current;
  const yesterday = getDateKey(-1);
  const currentStreak = current.lastStudyDateKey === yesterday ? current.currentStreak + 1 : 1;
  const next: StudyStreakState = {
    currentStreak,
    longestStreak: Math.max(current.longestStreak, currentStreak),
    lastStudyDateKey: today,
  };
  await writeImmediate(KEYS.studyStreak, next);
  for (const listener of streakListeners) listener(next);
  return next;
}

export async function getOfflineLease(): Promise<OfflineLease | null> {
  const raw = await SecureStore.getItemAsync(LEASE_KEY, STORE_OPTS);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<OfflineLease>;
    const ok = [p.userId, p.deviceId, p.issuedAt, p.expiresAt, p.signature].every((v) => typeof v === 'string');
    return ok ? (p as OfflineLease) : null;
  } catch (err) {
    console.warn('Corrupted offline lease:', err);
    return null;
  }
}

export async function saveOfflineLease(lease: OfflineLease | null): Promise<void> {
  if (!lease) await SecureStore.deleteItemAsync(LEASE_KEY, STORE_OPTS);
  else await SecureStore.setItemAsync(LEASE_KEY, JSON.stringify(lease), STORE_OPTS);
}

export async function getLastVerifiedServerTime(): Promise<string | null> {
  return SecureStore.getItemAsync(SERVER_TIME_KEY, STORE_OPTS);
}

export async function saveLastVerifiedServerTime(iso: string): Promise<void> {
  if (typeof iso === 'string' && !Number.isNaN(Date.parse(iso))) {
    await SecureStore.setItemAsync(SERVER_TIME_KEY, iso, STORE_OPTS);
  }
}

export async function ensureUserEncryptionKey(): Promise<string> {
  const existing = await SecureStore.getItemAsync(ENC_KEY, STORE_OPTS);
  if (existing && existing.length === 64) return existing;
  const key = generateRandomHex(32);
  await SecureStore.setItemAsync(ENC_KEY, key, STORE_OPTS);
  return key;
}

export async function clearAllLocalData(): Promise<void> {
  cancelPending();
  await inFlightFlush.catch(() => undefined);
  memCache.clear();
  const results = await Promise.allSettled([
    SecureStore.deleteItemAsync(LEASE_KEY, STORE_OPTS),
    SecureStore.deleteItemAsync(ENC_KEY, STORE_OPTS),
    SecureStore.deleteItemAsync(SERVER_TIME_KEY, STORE_OPTS),
    clearAuthStorage(),
    AsyncStorage.removeMany(Object.values(KEYS)),
  ]);
  for (const listener of settingsListeners) listener({ ...DEFAULT_SETTINGS });
  for (const listener of progressListeners) listener({});
  for (const listener of streakListeners) listener({ ...EMPTY_STREAK });
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}
