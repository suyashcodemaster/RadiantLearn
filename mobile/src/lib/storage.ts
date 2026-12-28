import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type {
  DownloadRecord,
  Lecture,
  OfflineLease,
  QualityOption,
} from '../../../shared/contracts';
import { DEFAULT_DAILY_CAP_MB } from '../config';
import { clearAuthStorage, generateRandomHex } from './supabase';

export interface UserSettings {
  wifiOnlyDownloads: boolean;
  dailyCellularCapMb: number;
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

const SETTINGS_KEY = 'rl_settings';
const PROGRESS_KEY = 'rl_progress';
const DOWNLOADS_KEY = 'rl_downloads';
const DATA_USAGE_KEY = 'rl_data_usage';
const LECTURES_CACHE_KEY = 'rl_lectures_cache';

const OFFLINE_LEASE_KEY = 'rl_offline_lease';
const LAST_VERIFIED_SERVER_TIME_KEY = 'rl_last_verified_server_time';
const USER_ENCRYPTION_KEY = 'rl_user_encryption_key';

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const DEFAULT_SETTINGS: UserSettings = {
  wifiOnlyDownloads: true,
  dailyCellularCapMb: DEFAULT_DAILY_CAP_MB,
  demoUrlTtlSeconds: null,
  demoLeaseMinutes: null,
  demoSubscriptionExpired: false,
};

type SettingsListener = (settings: UserSettings) => void;
type ProgressListener = (allProgress: Record<string, LectureProgress>) => void;

const settingsListeners = new Set<SettingsListener>();
const progressListeners = new Set<ProgressListener>();

export function subscribeSettings(listener: SettingsListener): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

export function subscribeProgress(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

export function getTodayDateKey(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`Corrupted JSON in AsyncStorage for key "${key}":`, err);
    return fallback;
  }
}

export async function getSettings(): Promise<UserSettings> {
  const stored = await readJson<Partial<UserSettings>>(SETTINGS_KEY, {});
  return {
    wifiOnlyDownloads:
      typeof stored.wifiOnlyDownloads === 'boolean'
        ? stored.wifiOnlyDownloads
        : DEFAULT_SETTINGS.wifiOnlyDownloads,
    dailyCellularCapMb:
      typeof stored.dailyCellularCapMb === 'number' &&
      Number.isFinite(stored.dailyCellularCapMb) &&
      stored.dailyCellularCapMb > 0
        ? stored.dailyCellularCapMb
        : DEFAULT_SETTINGS.dailyCellularCapMb,
    demoUrlTtlSeconds:
      typeof stored.demoUrlTtlSeconds === 'number' && Number.isFinite(stored.demoUrlTtlSeconds)
        ? stored.demoUrlTtlSeconds
        : null,
    demoLeaseMinutes:
      typeof stored.demoLeaseMinutes === 'number' && Number.isFinite(stored.demoLeaseMinutes)
        ? stored.demoLeaseMinutes
        : null,
    demoSubscriptionExpired: stored.demoSubscriptionExpired === true,
  };
}

export async function saveSettings(partial: Partial<UserSettings>): Promise<UserSettings> {
  const current = await getSettings();
  const next: UserSettings = { ...current, ...partial };
  await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  for (const listener of settingsListeners) {
    listener(next);
  }
  return next;
}

export async function getAllProgress(): Promise<Record<string, LectureProgress>> {
  const stored = await readJson<Record<string, LectureProgress> | null>(PROGRESS_KEY, null);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function getProgress(lectureId: string): Promise<LectureProgress | null> {
  const all = await getAllProgress();
  return all[lectureId] ?? null;
}

export async function saveProgress(lectureId: string, progress: LectureProgress): Promise<void> {
  const all = await getAllProgress();
  const next = { ...all, [lectureId]: progress };
  await AsyncStorage.setItem(PROGRESS_KEY, JSON.stringify(next));
  for (const listener of progressListeners) {
    listener(next);
  }
}

export async function getDownloads(): Promise<Record<string, DownloadRecord>> {
  const stored = await readJson<Record<string, DownloadRecord> | null>(DOWNLOADS_KEY, null);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function saveDownload(record: DownloadRecord): Promise<void> {
  const all = await getDownloads();
  all[record.lectureId] = record;
  await AsyncStorage.setItem(DOWNLOADS_KEY, JSON.stringify(all));
}

export async function removeDownload(lectureId: string): Promise<void> {
  const all = await getDownloads();
  if (lectureId in all) {
    delete all[lectureId];
    await AsyncStorage.setItem(DOWNLOADS_KEY, JSON.stringify(all));
  }
}

export async function getDataUsage(): Promise<DataUsageState> {
  const today = getTodayDateKey();
  const stored = await readJson<Partial<DataUsageState> | null>(DATA_USAGE_KEY, null);
  const byLectureBytes =
    stored?.byLectureBytes && typeof stored.byLectureBytes === 'object'
      ? stored.byLectureBytes
      : {};

  if (!stored || stored.dateKey !== today) {
    return {
      dateKey: today,
      dailyCellularBytes: 0,
      byLectureBytes,
    };
  }

  return {
    dateKey: stored.dateKey,
    dailyCellularBytes:
      typeof stored.dailyCellularBytes === 'number' && Number.isFinite(stored.dailyCellularBytes)
        ? stored.dailyCellularBytes
        : 0,
    byLectureBytes,
  };
}

export async function saveDataUsage(state: DataUsageState): Promise<void> {
  await AsyncStorage.setItem(DATA_USAGE_KEY, JSON.stringify(state));
}

export async function getCachedLectures(): Promise<Lecture[]> {
  const stored = await readJson<Lecture[] | null>(LECTURES_CACHE_KEY, null);
  return Array.isArray(stored) ? stored : [];
}

export async function saveCachedLectures(lectures: Lecture[]): Promise<void> {
  await AsyncStorage.setItem(LECTURES_CACHE_KEY, JSON.stringify(lectures));
}

export async function getOfflineLease(): Promise<OfflineLease | null> {
  const raw = await SecureStore.getItemAsync(OFFLINE_LEASE_KEY, SECURE_STORE_OPTIONS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OfflineLease>;
    if (
      typeof parsed.userId !== 'string' ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.issuedAt !== 'string' ||
      typeof parsed.expiresAt !== 'string' ||
      typeof parsed.signature !== 'string'
    ) {
      return null;
    }
    return parsed as OfflineLease;
  } catch (err) {
    console.warn('Corrupted offline lease in SecureStore:', err);
    return null;
  }
}

export async function saveOfflineLease(lease: OfflineLease | null): Promise<void> {
  if (!lease) {
    await SecureStore.deleteItemAsync(OFFLINE_LEASE_KEY, SECURE_STORE_OPTIONS);
    return;
  }
  await SecureStore.setItemAsync(OFFLINE_LEASE_KEY, JSON.stringify(lease), SECURE_STORE_OPTIONS);
}

export async function getLastVerifiedServerTime(): Promise<string | null> {
  return SecureStore.getItemAsync(LAST_VERIFIED_SERVER_TIME_KEY, SECURE_STORE_OPTIONS);
}

export async function saveLastVerifiedServerTime(iso: string): Promise<void> {
  if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso))) {
    return;
  }
  await SecureStore.setItemAsync(LAST_VERIFIED_SERVER_TIME_KEY, iso, SECURE_STORE_OPTIONS);
}

export async function ensureUserEncryptionKey(): Promise<string> {
  const existing = await SecureStore.getItemAsync(USER_ENCRYPTION_KEY, SECURE_STORE_OPTIONS);
  if (existing && existing.length === 64) {
    return existing;
  }
  const key = generateRandomHex(32);
  await SecureStore.setItemAsync(USER_ENCRYPTION_KEY, key, SECURE_STORE_OPTIONS);
  return key;
}

export async function clearAllLocalData(): Promise<void> {
  const tasks: Promise<unknown>[] = [
    SecureStore.deleteItemAsync(OFFLINE_LEASE_KEY, SECURE_STORE_OPTIONS),
    SecureStore.deleteItemAsync(USER_ENCRYPTION_KEY, SECURE_STORE_OPTIONS),
    SecureStore.deleteItemAsync(LAST_VERIFIED_SERVER_TIME_KEY, SECURE_STORE_OPTIONS),
    clearAuthStorage(),
    AsyncStorage.removeMany([
      SETTINGS_KEY,
      PROGRESS_KEY,
      DOWNLOADS_KEY,
      DATA_USAGE_KEY,
      LECTURES_CACHE_KEY,
    ]),
  ];

  const results = await Promise.allSettled(tasks);
  for (const listener of settingsListeners) {
    listener({ ...DEFAULT_SETTINGS });
  }
  for (const listener of progressListeners) {
    listener({});
  }

  const firstRejection = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (firstRejection) {
    throw firstRejection.reason;
  }
}
