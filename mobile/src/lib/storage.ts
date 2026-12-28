import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { DownloadRecord, Lecture, OfflineLease, QualityOption } from '../../../shared/contracts';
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
} as const;
const LEASE_KEY = 'rl_offline_lease';
const SERVER_TIME_KEY = 'rl_last_verified_server_time';
const ENC_KEY = 'rl_user_encryption_key';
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

const settingsListeners = new Set<(s: UserSettings) => void>();
const progressListeners = new Set<(p: Record<string, LectureProgress>) => void>();

export function subscribeSettings(listener: (s: UserSettings) => void): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

export function subscribeProgress(listener: (p: Record<string, LectureProgress>) => void): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

function getTodayDateKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`Corrupted JSON in AsyncStorage "${key}":`, err);
    return fallback;
  }
}

export async function getSettings(): Promise<UserSettings> {
  const s = await readJson<Partial<UserSettings>>(KEYS.settings, {});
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
  await AsyncStorage.setItem(KEYS.settings, JSON.stringify(next));
  for (const listener of settingsListeners) listener(next);
  return next;
}

export async function getAllProgress(): Promise<Record<string, LectureProgress>> {
  const stored = await readJson<Record<string, LectureProgress> | null>(KEYS.progress, null);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function getProgress(lectureId: string): Promise<LectureProgress | null> {
  return (await getAllProgress())[lectureId] ?? null;
}

export async function saveProgress(lectureId: string, progress: LectureProgress): Promise<void> {
  const next = { ...(await getAllProgress()), [lectureId]: progress };
  await AsyncStorage.setItem(KEYS.progress, JSON.stringify(next));
  for (const listener of progressListeners) listener(next);
}

export async function getDownloads(): Promise<Record<string, DownloadRecord>> {
  const stored = await readJson<Record<string, DownloadRecord> | null>(KEYS.downloads, null);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function saveDownload(record: DownloadRecord): Promise<void> {
  const all = await getDownloads();
  all[record.lectureId] = record;
  await AsyncStorage.setItem(KEYS.downloads, JSON.stringify(all));
}

export async function removeDownload(lectureId: string): Promise<void> {
  const all = await getDownloads();
  if (!(lectureId in all)) return;
  delete all[lectureId];
  await AsyncStorage.setItem(KEYS.downloads, JSON.stringify(all));
}

export async function getDataUsage(): Promise<DataUsageState> {
  const today = getTodayDateKey();
  const stored = await readJson<Partial<DataUsageState> | null>(KEYS.dataUsage, null);
  const byLectureBytes =
    stored?.byLectureBytes && typeof stored.byLectureBytes === 'object' ? stored.byLectureBytes : {};
  const dailyCellularBytes =
    stored?.dateKey === today && typeof stored.dailyCellularBytes === 'number' && Number.isFinite(stored.dailyCellularBytes)
      ? stored.dailyCellularBytes
      : 0;
  return { dateKey: today, dailyCellularBytes, byLectureBytes };
}

export async function saveDataUsage(state: DataUsageState): Promise<void> {
  await AsyncStorage.setItem(KEYS.dataUsage, JSON.stringify(state));
}

export async function getCachedLectures(): Promise<Lecture[]> {
  const stored = await readJson<Lecture[] | null>(KEYS.lecturesCache, null);
  return Array.isArray(stored) ? stored : [];
}

export async function saveCachedLectures(lectures: Lecture[]): Promise<void> {
  await AsyncStorage.setItem(KEYS.lecturesCache, JSON.stringify(lectures));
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
  const results = await Promise.allSettled([
    SecureStore.deleteItemAsync(LEASE_KEY, STORE_OPTS),
    SecureStore.deleteItemAsync(ENC_KEY, STORE_OPTS),
    SecureStore.deleteItemAsync(SERVER_TIME_KEY, STORE_OPTS),
    clearAuthStorage(),
    AsyncStorage.removeMany(Object.values(KEYS)),
  ]);
  for (const listener of settingsListeners) listener({ ...DEFAULT_SETTINGS });
  for (const listener of progressListeners) listener({});
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}
